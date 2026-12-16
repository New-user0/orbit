import { Bus } from "@orbit/core/bus"
import { Image } from "@orbit/core/image"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import type { LocationServices } from "@orbit/core/location-services"
import { Plugin } from "@orbit/core/plugin"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { Skill } from "@orbit/core/skill"
import type { Location } from "@orbit/schema/location"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Effect, Layer, LayerMap } from "effect"
import { defaultPermissionMode } from "./permission-mode"
import { trustedProject } from "./project-trust"

// Plain-prompt unit fixtures use virtual directories, in a project that is trusted, as core `Session` asks before it
// admits a prompt.
export const promptLocationNode = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* LayerMap.make(
        (_ref: Location.Ref) =>
          Layer.merge(
            LayerNode.compile(LayerNode.group([PluginHooks.node, Image.node, Skill.node, Plugin.node]), {
              replacements: [
                Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
              ],
            }),
            Layer.merge(defaultPermissionMode, trustedProject),
          ) as Layer.Layer<LocationServices>,
      )
    }),
  ),
  deps: [Bus.node],
})
