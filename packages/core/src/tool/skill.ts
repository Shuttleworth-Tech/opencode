export * as SkillTool from "./skill"

import path from "path"
import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { FSUtil } from "../fs-util"
import { SkillV2 } from "../skill"
import { PermissionV2 } from "../permission"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "skill"

// Hard caps for the file scan. The list of files is no longer truncated
// (every file in the skill directory is surfaced to the model), but the
// number of files that get an inline text preview is capped to keep token
// cost bounded for skills with many resources.
const SNIPPET_LINES = 30 // First N lines of each text file shown inline
const SNIPPET_MAX_FILES = 20 // Beyond this, files are listed path-only
const SNIPPET_MAX_BYTES = 64 * 1024 // Files larger than this are listed path-only

/**
 * A skill file entry. `snippet` is the first {@link SNIPPET_LINES} lines of
 * the file when it is a small text/markdown file; `undefined` for binaries,
 * large files, or files beyond {@link SNIPPET_MAX_FILES}.
 */
export type FileEntry = {
  path: string
  snippet?: string
}

/**
 * Read a short text preview of a file. Returns `undefined` for binaries
 * (NUL-byte detection), files larger than {@link SNIPPET_MAX_BYTES}, or any
 * read error — those are surfaced path-only. Mirrors the V1 (TUI) readSnippet
 * in packages/opencode/src/tool/skill.ts so both skill tools share identical
 * guard semantics.
 */
const readSnippet = (fs: FSUtil.Interface, filePath: string): Effect.Effect<string | undefined> =>
  fs.readFile(filePath).pipe(
    Effect.map((bytes) => {
      if (bytes.byteLength > SNIPPET_MAX_BYTES) return undefined
      if (bytes.includes(0)) return undefined // binary
      const text = new TextDecoder().decode(bytes)
      const lines = text.split("\n").slice(0, SNIPPET_LINES)
      return lines.length === SNIPPET_LINES ? lines.join("\n") : text.trim()
    }),
    Effect.catch(() => Effect.succeed<string | undefined>(undefined)),
  )

export const Input = Schema.Struct({
  name: Schema.String.annotate({ description: "The name of the skill from the available skills list" }),
})

export const Output = Schema.Struct({
  name: Schema.String,
  directory: Schema.String,
  output: Schema.String,
})

export const description = [
  "Load a specialized skill when the task at hand matches one of the available skills in the system context.",
  "",
  "Use this tool to inject the skill's instructions and resources into the current conversation. The output may contain detailed workflow guidance as well as references to scripts, files, etc. in the same directory as the skill.",
  "",
  "The skill name must match one of the available skills in the system context.",
].join("\n")

export const toModelOutput = (skill: SkillV2.Info, files: ReadonlyArray<FileEntry>) => {
  const directory = path.dirname(skill.location)
  const fileLines = files.map((file) => {
    if (file.snippet === undefined) return `<file>${file.path}</file>`
    return `<file path="${file.path}">\n${file.snippet}\n</file>`
  })
  return [
    `<skill_content name="${skill.name}">`,
    `# Skill: ${skill.name}`,
    "",
    skill.content.trim(),
    "",
    `Base directory for this skill: ${directory}`,
    "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
    "When a file below is relevant to your task, read its FULL content using the Read tool.",
    "Text previews below show only the first 30 lines; binaries and overflow files are listed path-only.",
    "",
    "<skill_files>",
    ...fileLines,
    "</skill_files>",
    "</skill_content>",
  ].join("\n")
}

const unableToLoad = (name: string, error?: unknown) =>
  new ToolFailure({ message: `Unable to load skill ${name}`, error })

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const fs = yield* FSUtil.Service
    const skills = yield* SkillV2.Service
    const permission = yield* PermissionV2.Service
    yield* tools
      .register({
        [name]: Tool.make({
          description,
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [{ type: "text", text: output.output }],
          execute: (input, context) =>
            Effect.gen(function* () {
              const current = yield* skills.list()
              const skill = current.find((skill) => skill.name === input.name)
              if (!skill) return yield* unableToLoad(input.name)
              return yield* Effect.gen(function* () {
                yield* permission.assert({
                  action: name,
                  resources: [skill.name],
                  save: [skill.name],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                })
                const directory = path.dirname(skill.location)
                const allPaths =
                  path.basename(skill.location) === "SKILL.md"
                    ? (yield* fs.glob("**/*", { cwd: directory, absolute: true, include: "file", dot: true }))
                        .filter((file) => path.basename(file) !== "SKILL.md")
                        .toSorted()
                    : []
                // Read a short text preview for the first N files so the model
                // can decide whether a resource is relevant without a second
                // tool round-trip. Files beyond the cap (and binaries / large
                // files, which readSnippet rejects) are listed path-only.
                const snippetPaths = allPaths.slice(0, SNIPPET_MAX_FILES)
                const snippets = yield* Effect.forEach(
                  snippetPaths,
                  (filePath): Effect.Effect<FileEntry> =>
                    readSnippet(fs, filePath).pipe(
                      Effect.map((snippet) => (snippet === undefined ? { path: filePath } : { path: filePath, snippet })),
                    ),
                  { concurrency: "unbounded" },
                )
                const tail: FileEntry[] = allPaths.slice(SNIPPET_MAX_FILES).map((filePath) => ({ path: filePath }))
                const files: FileEntry[] = [...snippets, ...tail]
                return {
                  name: skill.name,
                  directory,
                  output: toModelOutput(skill, files),
                }
              }).pipe(Effect.mapError((error) => unableToLoad(input.name, error)))
            }),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/skill",
  layer,
  deps: [ToolRegistry.node, FSUtil.node, SkillV2.node, PermissionV2.node],
})
