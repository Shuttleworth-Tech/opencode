import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SkillV2 } from "@opencode-ai/core/skill"
import { SkillTool } from "@opencode-ai/core/tool/skill"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { toolIdentity, executeTool, settleTool, toolDefinitions } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_skill_tool_test")

const unitInfo: SkillV2.Info = {
  name: "effect",
  description: "Use Effect",
  location: AbsolutePath.make("/tmp/skill/SKILL.md"),
  content: "# Effect\n\nGuidance",
}

describe("SkillTool.toModelOutput", () => {
  test("renders a file WITH a snippet using the path-attribute form", () => {
    const out = SkillTool.toModelOutput(unitInfo, [{ path: "/tmp/skill/reference.md", snippet: "line one\nline two" }])
    expect(out).toContain('<file path="/tmp/skill/reference.md">\nline one\nline two\n</file>')
    expect(out).not.toContain("<file>/tmp/skill/reference.md</file>")
  })

  test("renders a snippet-less file path-only (no path attribute)", () => {
    const out = SkillTool.toModelOutput(unitInfo, [{ path: "/tmp/skill/binary.dat" }])
    expect(out).toContain("<file>/tmp/skill/binary.dat</file>")
    expect(out).not.toContain('<file path="/tmp/skill/binary.dat"')
  })

  test("emits the explicit Read-the-full-file instruction", () => {
    expect(SkillTool.toModelOutput(unitInfo, [])).toContain("read its FULL content using the Read tool")
  })

  test("surfaces every file even when the count exceeds the snippet cap", () => {
    const entries = Array.from({ length: 25 }, (_, i) => ({ path: `/tmp/skill/file-${i}.md` }))
    const out = SkillTool.toModelOutput(unitInfo, entries)
    for (const entry of entries) expect(out).toContain(`<file>${entry.path}</file>`)
  })
})

describe("SkillTool", () => {
  it.live("lists available skills, authorizes the selected name, and loads model-facing content", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "effect")
          const location = path.join(directory, "SKILL.md")
          const reference = path.join(directory, "reference.md")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
          yield* Effect.promise(() =>
            Promise.all([fs.writeFile(location, "unused"), fs.writeFile(reference, "reference")]),
          )

          const info: SkillV2.Info = {
            name: "effect",
            description: "Use Effect",
            location: AbsolutePath.make(location),
            content: "# Effect\n\nGuidance",
          }
          let current = [info]
          const assertions: PermissionV2.AssertInput[] = []
          let deny = false
          const permission = Layer.succeed(
            PermissionV2.Service,
            PermissionV2.Service.of({
              assert: (input) =>
                Effect.sync(() => assertions.push(input)).pipe(
                  Effect.andThen(deny ? Effect.fail(new PermissionV2.BlockedError({ rules: [] })) : Effect.void),
                ),
              ask: () => Effect.die("unused"),
              reply: () => Effect.die("unused"),
              get: () => Effect.die("unused"),
              forSession: () => Effect.die("unused"),
              list: () => Effect.die("unused"),
            }),
          )
          const skills = Layer.succeed(
            SkillV2.Service,
            SkillV2.Service.of({
              transform: (_transform) => Effect.die("unused"),
              reload: () => Effect.die("unused"),
              sources: () => Effect.die("unused"),
              list: () => Effect.succeed(current),
            }),
          )
          const skillToolLayer = AppNodeBuilder.build(
            LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, SkillTool.node]),
            [
              [PermissionV2.node, permission],
              [SkillV2.node, skills],
              [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
            ],
          )

          return yield* Effect.gen(function* () {
            const registry = yield* ToolRegistry.Service
            expect((yield* toolDefinitions(registry))[0]).toMatchObject({
              name: "skill",
              description: SkillTool.description,
            })
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-skill", name: "skill", input: { name: "effect" } },
              }),
            ).toEqual({
              type: "text",
              value: SkillTool.toModelOutput(info, [{ path: reference, snippet: "reference" }]),
            })
            expect(SkillTool.toModelOutput(info, [{ path: reference, snippet: "reference" }])).toContain(
              `Base directory for this skill: ${directory}`,
            )
            expect(
              yield* settleTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-skill-overflow", name: "skill", input: { name: "effect" } },
              }),
            ).toMatchObject({
              result: { type: "text", value: SkillTool.toModelOutput(info, [{ path: reference, snippet: "reference" }]) },
              output: { structured: { name: "effect" } },
            })
            expect(assertions).toMatchObject([
              { sessionID, action: "skill", resources: ["effect"], save: ["effect"] },
              { sessionID, action: "skill", resources: ["effect"], save: ["effect"] },
            ])
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-missing-skill", name: "skill", input: { name: "missing" } },
              }),
            ).toEqual({ type: "error", value: "Unable to load skill missing" })
            deny = true
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-denied-skill", name: "skill", input: { name: "effect" } },
              }),
            ).toEqual({ type: "error", value: "Unable to load skill effect" })
            deny = false
            const flat = SkillV2.Info.make({
              name: "public",
              description: "Public guidance",
              location: AbsolutePath.make(path.join(tmp.path, "public.md")),
              content: "Public",
            })
            yield* Effect.promise(() =>
              Promise.all([
                fs.writeFile(flat.location, "public"),
                fs.writeFile(path.join(tmp.path, "secret.md"), "secret"),
              ]),
            )
            current = [flat]
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-flat-skill", name: "skill", input: { name: "public" } },
              }),
            ).toEqual({ type: "text", value: SkillTool.toModelOutput(flat, []) })
          }).pipe(Effect.provide(skillToolLayer))
        }),
      ),
    ),
  )

  it.live("lists every file, snippets the first 20, and leaves binary/large/overflow files path-only", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "multi")
          const location = path.join(directory, "SKILL.md")
          // `aa-` prefix forces these to sort FIRST, so they land inside the
          // 20-file snippet window and exercise the binary/size guards
          // (rather than the >20 overflow path).
          const binFile = path.join(directory, "aa-binary.dat")
          const bigFile = path.join(directory, "aa-big.txt")
          const textFiles = Array.from({ length: 22 }, (_, i) => {
            const n = String(i + 1).padStart(2, "0")
            return { path: path.join(directory, `file-${n}.txt`), body: `content-${n}` }
          })
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
          yield* Effect.promise(() =>
            Promise.all([
              fs.writeFile(location, "unused"),
              fs.writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a])),
              fs.writeFile(bigFile, "x".repeat(70_000)),
              ...textFiles.map((f) => fs.writeFile(f.path, f.body)),
            ]),
          )

          const info: SkillV2.Info = {
            name: "multi",
            description: "Multi",
            location: AbsolutePath.make(location),
            content: "# Multi\n\nGuidance",
          }
          const current = [info]
          const permission = Layer.succeed(
            PermissionV2.Service,
            PermissionV2.Service.of({
              assert: () => Effect.void,
              ask: () => Effect.die("unused"),
              reply: () => Effect.die("unused"),
              get: () => Effect.die("unused"),
              forSession: () => Effect.die("unused"),
              list: () => Effect.die("unused"),
            }),
          )
          const skills = Layer.succeed(
            SkillV2.Service,
            SkillV2.Service.of({
              transform: (_transform: unknown) => Effect.die("unused"),
              reload: () => Effect.die("unused"),
              sources: () => Effect.die("unused"),
              list: () => Effect.succeed(current),
            }),
          )
          const skillToolLayer = AppNodeBuilder.build(
            LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, SkillTool.node]),
            [
              [PermissionV2.node, permission],
              [SkillV2.node, skills],
              [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
            ],
          )

          return yield* Effect.gen(function* () {
            const registry = yield* ToolRegistry.Service
            const result = yield* executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: { type: "tool-call", id: "call-multi", name: "skill", input: { name: "multi" } },
            })
            expect(result.type).toBe("text")
            const value = result.type === "text" ? result.value : ""

            // Every file is surfaced (no limit:10 truncation): 22 text + 2 guards = 24.
            for (const f of [binFile, bigFile, ...textFiles.map((t) => t.path)]) expect(value).toContain(f)

            // Binary and >64KB files are path-only (no snippet), even though
            // they sort inside the 20-file snippet window.
            expect(value).toContain(`<file>${binFile}</file>`)
            expect(value).not.toContain(`<file path="${binFile}"`)
            expect(value).toContain(`<file>${bigFile}</file>`)
            expect(value).not.toContain(`<file path="${bigFile}"`)

            // Small text files inside the window get an inline snippet.
            const first = textFiles[0]
            expect(value).toContain(`<file path="${first.path}">\n${first.body}\n</file>`)

            // Files beyond the 20-file cap are path-only (overflow).
            const overflow = textFiles[textFiles.length - 1]
            expect(value).toContain(`<file>${overflow.path}</file>`)
            expect(value).not.toContain(`<file path="${overflow.path}"`)
          }).pipe(Effect.provide(skillToolLayer))
        }),
      ),
    ),
  )
})
