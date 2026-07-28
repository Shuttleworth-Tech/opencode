import path from "path"
import { readFile } from "node:fs/promises"
import { Effect, Schema } from "effect"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Skill } from "../skill"
import * as Tool from "./tool"
import DESCRIPTION from "./skill.txt"

// Hard caps for the file scan. Every file is listed (no truncation); the
// number of files that get an inline text preview is capped to keep token
// cost bounded for skills with many resources.
const SNIPPET_LINES = 30
const SNIPPET_MAX_FILES = 20
const SNIPPET_MAX_BYTES = 64 * 1024

type FileEntry = { path: string; snippet?: string }

async function readSnippet(filePath: string): Promise<string | undefined> {
  try {
    const buf = await readFile(filePath)
    if (buf.byteLength > SNIPPET_MAX_BYTES) return undefined
    // Reject files with NUL bytes (binary).
    if (buf.includes(0)) return undefined
    const text = buf.toString("utf-8")
    const lines = text.split("\n").slice(0, SNIPPET_LINES)
    return lines.length === SNIPPET_LINES ? lines.join("\n") : text.trim()
  } catch {
    return undefined
  }
}

export const Parameters = Schema.Struct({
  name: Schema.String.annotate({ description: "The name of the skill from available_skills" }),
})

export const SkillTool = Tool.define(
  "skill",
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const ripgrep = yield* Ripgrep.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const info = yield* skill
            .require(params.name)
            .pipe(Effect.catchTag("Skill.NotFoundError", (error) => Effect.die(new Error(error.message))))

          yield* ctx.ask({
            permission: "skill",
            patterns: [params.name],
            always: [params.name],
            metadata: {},
          })

          const dir = path.dirname(info.location)
          const base = dir
          const allFiles = yield* ripgrep.find({
            cwd: dir,
            pattern: "!**/SKILL.md",
            hidden: true,
            follow: false,
            signal: ctx.abort,
            limit: Number.MAX_SAFE_INTEGER,
          })
          const snippetPaths = allFiles.slice(0, SNIPPET_MAX_FILES).map((f) => path.resolve(dir, f.path))
          const tail = allFiles.slice(SNIPPET_MAX_FILES).map((f) => path.resolve(dir, f.path))
          const snippets = yield* Effect.promise(() =>
            Promise.all(
              snippetPaths.map(async (filePath) => {
                const snippet = await readSnippet(filePath)
                return { path: filePath, ...(snippet !== undefined ? { snippet } : {}) } satisfies FileEntry
              }),
            ),
          )
          const files: FileEntry[] = [
            ...snippets,
            ...tail.map((filePath) => ({ path: filePath })),
          ]

          return {
            title: `Loaded skill: ${info.name}`,
            output: [
              `<skill_content name="${info.name}">`,
              `# Skill: ${info.name}`,
              "",
              info.content.trim(),
              "",
              `Base directory for this skill: ${base}`,
              "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
              "When a file below is relevant to your task, read its FULL content using the Read tool.",
              "Text previews below show only the first 30 lines; binaries and large files are listed path-only.",
              "",
              "<skill_files>",
              ...files.map((file) =>
                file.snippet === undefined
                  ? `<file>${file.path}</file>`
                  : `<file path="${file.path}">\n${file.snippet}\n</file>`,
              ),
              "</skill_files>",
              "</skill_content>",
            ].join("\n"),
            metadata: {
              name: info.name,
              dir,
            },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
