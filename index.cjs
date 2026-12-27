"use strict";
// dsh-glob-hint 0.1.0 — appends one hint sentence when a multi-segment glob pattern returns
// "No files found" for a `path` outside the session working directory.
//
// Why: the upstream glob tool runs `rg --files --glob=<pattern> ... -- <path>` with the process
//   working directory pinned to the session working directory. ripgrep resolves a pattern that
//   contains "/" against the process working directory; `path` is only the traversal root. So when
//   `path` is not the working directory, a multi-segment pattern always comes back empty, even when
//   matching files exist. Workaround: prefix the pattern with a leading double-star segment.
//
// What this plugin does: exactly one thing — when every criterion below holds, it appends one hint
//   text block after the original result. It never re-runs the tool, never changes the arguments,
//   never touches non-empty results, never touches `grep`, and never changes glob semantics.
//
// Hook: `tools/post-execute` (waterfall). It awaits `next()` first and inspects only the final
//   decision, so downstream hooks keep priority.
//
// Criteria (all must hold):
//   1. exec.name === "glob"
//   2. decision.kind === "accept", no own `value`, and the text trims to exactly "No files found"
//   3. exec.arguments.path is a non-empty string
//   4. exec.arguments.pattern contains "/" and does not already start with a double-star segment
//   Plus, when the session working directory is known: a `path` that resolves to the working
//   directory itself is a genuine empty result and is left alone. When the working directory cannot
//   be resolved, this extra rule is skipped and only the four criteria above apply.
//
// Failure mode: everything is wrapped in try/catch; on any error the original decision is returned.
//
// Config: { hintText?: string } — custom hint; the `{pattern}` placeholder is replaced with the
//   actual pattern, a text without the placeholder is used verbatim, blank text is treated as unset.
// Env:    DSH_GLOB_HINT_OFF=1 disables the plugin (read on every call; only the exact string "1").
//         DSH_GLOB_HINT_TEXT overrides the hint text (same placeholder, same rules; takes
//         precedence over the plugin config).

const path = require("node:path");

const VERSION = "0.1.0";
const EMPTY_TEXT = "No files found"; // the upstream empty-result text
const OFF_ENV = "DSH_GLOB_HINT_OFF";
const TEXT_ENV = "DSH_GLOB_HINT_TEXT";
const HINT_MARK = "[hint]";
const DEFAULT_HINT =
	`${HINT_MARK} An empty result does not necessarily mean there are no files: a pattern that contains "/" ` +
	"is resolved against the session working directory, while `path` only decides where the search starts. " +
	"To match under `path`, retry with the pattern `**/{pattern}`; or list the target with `ls` first.";

// Hint text: env overrides config, config overrides the built-in default. The `{pattern}`
// placeholder is replaced with the actual pattern; a custom text without it is used verbatim.
function hintText(pattern, custom) {
	const template = typeof custom === "string" && custom.trim() !== "" ? custom : DEFAULT_HINT;
	return template.includes("{pattern}") ? template.split("{pattern}").join(pattern) : template;
}

// Content lookup: prefer decision.content, fall back to result.content.
function contentOf(decision, result) {
	return Array.isArray(decision?.content) ? decision.content : Array.isArray(result?.content) ? result.content : [];
}

// Criteria 1-4 plus the empty-result text check. Returns { pattern, path, blocks } or null.
function precheck(exec, result, decision) {
	if (exec?.name !== "glob") return null;
	if (decision?.kind !== "accept" || Object.hasOwn(decision, "value")) return null;
	const args = exec.arguments;
	const p = args?.path;
	const pattern = args?.pattern;
	if (typeof p !== "string" || p.trim() === "") return null;
	if (typeof pattern !== "string" || !pattern.includes("/") || pattern.startsWith("**/")) return null;
	const blocks = contentOf(decision, result);
	if (blocks.length === 0) return null;
	let text = "";
	for (const b of blocks) {
		// Only plain text blocks: an empty glob result is a single text block; anything else is left alone.
		if (b?.type !== "text" || typeof b.text !== "string") return null;
		text += (text === "" ? "" : "\n") + b.text;
	}
	if (text.trim() !== EMPTY_TEXT) return null;
	return { pattern, path: p, blocks };
}

// A `path` that resolves to the working directory itself is a genuine empty result: no hint.
// When the working directory is unknown (undefined / empty), this rule is not applied.
function isWorkspaceItself(p, workspace) {
	if (typeof workspace !== "string" || workspace === "") return false;
	const ws = path.resolve(workspace);
	return path.resolve(ws, p) === ws;
}

// Pure decision (also called directly by the tests): returns a new decision with one hint block
// appended (original blocks untouched), or null when nothing should be appended.
function judge(exec, result, decision, workspace, custom) {
	const pre = precheck(exec, result, decision);
	if (pre === null) return null;
	if (isWorkspaceItself(pre.path, workspace)) return null;
	return { ...decision, content: [...pre.blocks, { type: "text", text: hintText(pre.pattern, custom) }] };
}

// Session working directory; returns undefined when it cannot be resolved (the caller then skips
// the working-directory rule).
async function workspaceOf(ctx, exec) {
	if (exec?.agent === undefined) return process.cwd();
	const wd = typeof ctx?.get === "function" ? ctx.get("workingDirectory") : undefined;
	if (wd === undefined || typeof wd.ensure !== "function") return undefined;
	return await wd.ensure(exec.agent, exec.signal);
}

module.exports = {
	name: "dsh-glob-hint",
	apply(ctx, config = {}) {
		let logger = null;
		try {
			// Both logger shapes are accepted: a factory function or an object with `warn`.
			logger = typeof ctx.logger === "function" ? ctx.logger("glob-hint") : ctx.logger && typeof ctx.logger.warn === "function" ? ctx.logger : null;
		} catch {}
		const configured = typeof config?.hintText === "string" ? config.hintText : undefined;
		ctx.on("tools/post-execute", async (exec, result, next) => {
			const decision = await next(); // waterfall contract: let downstream hooks decide first
			try {
				if (process.env[OFF_ENV] === "1") return decision;
				if (exec?.name !== "glob") return decision; // not glob: early exit, no working-directory lookup
				const pre = precheck(exec, result, decision);
				if (pre === null) return decision; // criteria not met / non-empty result: return as is
				let workspace;
				try {
					workspace = await workspaceOf(ctx, exec);
				} catch {
					workspace = undefined; // unknown working directory: skip that rule
				}
				const custom = process.env[TEXT_ENV] !== undefined ? process.env[TEXT_ENV] : configured;
				const out = judge(exec, result, decision, workspace, custom);
				return out === null ? decision : out;
			} catch (e) {
				try {
					logger?.warn?.(`[glob-hint] check failed, returning the original decision: ${e && e.message ? e.message : e}`);
				} catch {}
				return decision;
			}
		});
	},
};

// Direct surface for the tests.
module.exports._internal = { VERSION, EMPTY_TEXT, OFF_ENV, TEXT_ENV, HINT_MARK, DEFAULT_HINT, hintText, contentOf, precheck, isWorkspaceItself, judge, workspaceOf };
