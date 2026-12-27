"use strict";
// Offline checks for dsh-glob-hint. No network, no production data, no machine-specific paths.
// Run: node tests/drill.cjs   (the exit code decides pass/fail)

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const plugin = require("../index.cjs");
const { HINT_MARK, OFF_ENV, TEXT_ENV } = plugin._internal;

// Synthetic locations; they never have to exist because the plugin only resolves paths.
const ROOT = path.join(os.tmpdir(), "glob-hint-drill-paths");
const WS = path.join(ROOT, "workspace"); // session working directory
const OTHER = path.join(ROOT, "other"); // a `path` outside the working directory
const PATTERN = "projects/*.md";
const FIXED_PATTERN = "**/" + PATTERN;
const EMPTY = "No files found";

let pass = 0;
const fails = [];
async function ok(name, fn) {
	try {
		await fn();
		pass++;
		console.log(`  ok   ${name}`);
	} catch (e) {
		const msg = e && e.message ? e.message : String(e);
		fails.push({ name, msg });
		console.log(`  FAIL ${name}\n       ${msg}`);
	}
}

// Fake host: implements only the three surfaces the plugin uses (on / get / logger).
function makeCtx(opts = {}) {
	const hooks = {};
	const calls = { next: 0, ensure: 0 };
	const services = {};
	if (!opts.noService) {
		services.workingDirectory = {
			ensure(agent, signal) {
				calls.ensure++;
				if (opts.ensureThrows) return Promise.reject(new Error("WORKING_DIRECTORY_UNAVAILABLE"));
				return Promise.resolve(opts.workspace === undefined ? WS : opts.workspace);
			},
		};
	}
	return {
		hooks,
		calls,
		on(ev, fn) {
			hooks[ev] = fn;
			return () => delete hooks[ev];
		},
		get(name) {
			return services[name];
		},
		logger() {
			return { warn() {}, info() {} };
		},
	};
}

const emptyResult = (text = EMPTY) => ({ isError: false, content: [{ type: "text", text }] });
const execGlob = (args, extra = {}) => ({ name: "glob", arguments: args, signal: new AbortController().signal, agent: { session: {} }, ...extra });
const accept = (extra = {}) => ({ kind: "accept", ...extra });

function install(opts = {}, config = {}) {
	const ctx = makeCtx(opts);
	plugin.apply(ctx, config);
	return ctx;
}

// One call: take the real listener, let `next` return the given decision, return the output.
async function run(ctx, exec, result, decision) {
	const listener = ctx.hooks["tools/post-execute"];
	assert.ok(typeof listener === "function", "listener not registered");
	return await listener(exec, result, async () => decision);
}

const hasHint = (out) => Array.isArray(out?.content) && out.content.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.includes(HINT_MARK));
const lastBlock = (out) => out.content[out.content.length - 1];

async function main() {
	const savedOff = process.env[OFF_ENV];
	const savedText = process.env[TEXT_ENV];
	delete process.env[OFF_ENV];
	delete process.env[TEXT_ENV];

	console.log("[A] acceptance group (on, working directory = WS)");
	await ok("1 empty result + outside path + multi-segment pattern -> hint appended, original block untouched", async () => {
		const ctx = install();
		const result = emptyResult();
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), result, accept());
		assert.strictEqual(out.kind, "accept");
		assert.ok(hasHint(out), "hint expected");
		assert.strictEqual(out.content.length, 2);
		assert.deepStrictEqual(out.content[0], result.content[0], "the original text block must be untouched");
		assert.strictEqual(out.content[0].text, EMPTY);
		assert.ok(lastBlock(out).text.includes("`**/" + PATTERN + "`"), "the hint must show the pattern with the double-star prefix");
	});
	await ok("2 pattern already starts with the double-star prefix -> untouched (same decision)", async () => {
		const ctx = install();
		const decision = accept();
		const out = await run(ctx, execGlob({ pattern: FIXED_PATTERN, path: OTHER }), emptyResult(), decision);
		assert.strictEqual(out, decision);
		assert.ok(!hasHint(out));
	});
	await ok("3 empty result without path -> untouched", async () => {
		const ctx = install();
		const decision = accept();
		const out = await run(ctx, execGlob({ pattern: PATTERN }), emptyResult(), decision);
		assert.strictEqual(out, decision);
	});
	await ok("4 pattern without a slash -> untouched", async () => {
		const ctx = install();
		const decision = accept();
		const out = await run(ctx, execGlob({ pattern: "*.md", path: OTHER }), emptyResult(), decision);
		assert.strictEqual(out, decision);
	});
	await ok("5 non-empty result -> untouched, content identical to the no-hook baseline", async () => {
		const ctx = install();
		const text = "/a/projects/x.md\n/b/projects/y.md";
		const result = emptyResult(text);
		const decision = accept({ content: [{ type: "text", text }] });
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), result, decision);
		assert.strictEqual(out, decision);
		assert.deepStrictEqual(out.content, decision.content);
		assert.deepStrictEqual(out.content, result.content);
	});
	await ok("6 internal error (reading arguments throws) -> the original decision is returned", async () => {
		const ctx = install();
		const decision = accept();
		const bad = { name: "glob", get arguments() { throw new Error("boom"); }, agent: { session: {} } };
		const out = await run(ctx, bad, emptyResult(), decision);
		assert.strictEqual(out, decision, "on error the same decision must be returned");
	});
	await ok("6b object-shaped logger + internal error -> original decision, one warning recorded", async () => {
		const warns = [];
		const hooks = {};
		const ctx = {
			on(ev, fn) { hooks[ev] = fn; },
			get() { return { ensure: async () => WS }; },
			logger: { warn: (m) => warns.push(m) },
		};
		plugin.apply(ctx);
		const decision = accept();
		const bad = { name: "glob", get arguments() { throw new Error("boom2"); }, agent: { session: {} } };
		const out = await hooks["tools/post-execute"](bad, emptyResult(), async () => decision);
		assert.strictEqual(out, decision);
		assert.strictEqual(warns.length, 1, "the object-shaped logger must receive one warning");
		assert.ok(warns[0].includes("boom2"));
	});

	console.log("[B] switch");
	await ok("7 OFF=1 -> input 1 gets no hint", async () => {
		process.env[OFF_ENV] = "1";
		try {
			const ctx = install();
			const decision = accept();
			const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), decision);
			assert.strictEqual(out, decision);
			assert.ok(!hasHint(out));
		} finally {
			delete process.env[OFF_ENV];
		}
	});
	await ok("7b only the exact string 1 disables (0 / true / empty -> hint)", async () => {
		for (const v of ["0", "true", ""]) {
			process.env[OFF_ENV] = v;
			try {
				const ctx = install();
				const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
				assert.ok(hasHint(out), `OFF=${JSON.stringify(v)} must be treated as unset`);
			} finally {
				delete process.env[OFF_ENV];
			}
		}
	});
	await ok("7c the switch is read live (setting OFF=1 after install takes effect)", async () => {
		const ctx = install();
		const before = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
		assert.ok(hasHint(before));
		process.env[OFF_ENV] = "1";
		try {
			const after = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
			assert.ok(!hasHint(after));
		} finally {
			delete process.env[OFF_ENV];
		}
	});

	console.log("[C] working-directory rule");
	await ok("8 path is the working directory itself (absolute / dot / trailing slash / relative) -> no hint", async () => {
		for (const p of [WS, ".", WS + path.sep, "./", path.relative(WS, WS) || "."]) {
			const ctx = install();
			const decision = accept();
			const out = await run(ctx, execGlob({ pattern: PATTERN, path: p }), emptyResult(), decision);
			assert.strictEqual(out, decision, `path=${JSON.stringify(p)} must not get a hint`);
		}
	});
	await ok("8b path is a subdirectory of the working directory -> hint", async () => {
		const ctx = install();
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: path.join(WS, "projects") }), emptyResult(), accept());
		assert.ok(hasHint(out));
	});
	await ok("9 working-directory service missing -> only the four criteria apply (hint)", async () => {
		const ctx = install({ noService: true });
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
		assert.ok(hasHint(out));
	});
	await ok("9b ensure rejects -> degrade to the four criteria (hint), never an error", async () => {
		const ctx = install({ ensureThrows: true });
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
		assert.ok(hasHint(out));
	});
	await ok("9c exec.agent missing -> working directory is process.cwd(), ensure is not called", async () => {
		const ctx = install();
		const decision = accept();
		const out = await run(ctx, { name: "glob", arguments: { pattern: PATTERN, path: process.cwd() } }, emptyResult(), decision);
		assert.strictEqual(out, decision, "path equal to process.cwd() must not get a hint");
		assert.strictEqual(ctx.calls.ensure, 0, "ensure must not be called when agent is missing");
	});

	console.log("[D] decision shapes and content lookup");
	await ok("10 decision with value (direct-call path) -> untouched", async () => {
		const ctx = install();
		const decision = accept({ value: { root: ".", paths: [] } });
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), decision);
		assert.strictEqual(out, decision);
	});
	await ok("11 decision.kind = block -> untouched", async () => {
		const ctx = install();
		const decision = { kind: "block", feedback: [{ type: "text", text: EMPTY }] };
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), decision);
		assert.strictEqual(out, decision);
	});
	await ok("12 not glob (grep with the same empty result) -> untouched", async () => {
		const ctx = install();
		const decision = accept();
		const out = await run(ctx, { name: "grep", arguments: { pattern: PATTERN, path: OTHER } }, emptyResult(), decision);
		assert.strictEqual(out, decision);
	});
	await ok("13 decision.content missing -> result.content is used, original block untouched", async () => {
		const ctx = install();
		const result = emptyResult();
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), result, accept());
		assert.ok(hasHint(out));
		assert.deepStrictEqual(out.content[0], result.content[0]);
		assert.strictEqual(out.content.length, 2);
	});
	await ok("14 spill-to-disk text already written by a downstream hook -> untouched", async () => {
		const ctx = install();
		const spill = "/a.md\n/b.md\n\n(Showing 2 of 900 paths. Full sorted result stored at: /tmp/glob-results.txt. Read it with the read tool.)";
		const decision = accept({ content: [{ type: "text", text: spill }] });
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(spill), decision);
		assert.strictEqual(out, decision);
		assert.deepStrictEqual(out.content, decision.content);
	});
	await ok("15 leading/trailing whitespace -> trimmed comparison, hint appended, original block untouched", async () => {
		const ctx = install();
		const result = emptyResult("  No files found \n");
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), result, accept());
		assert.ok(hasHint(out));
		assert.strictEqual(out.content[0].text, "  No files found \n");
	});
	await ok("16 additionalContexts preserved", async () => {
		const ctx = install();
		const ctxs = [{ id: "m1", role: "user", content: [{ type: "text", text: "x" }] }];
		const decision = accept({ additionalContexts: ctxs });
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), decision);
		assert.ok(hasHint(out));
		assert.deepStrictEqual(out.additionalContexts, ctxs);
	});
	await ok("17 slightly different text (trailing dot / empty / extra line / mixed block) -> untouched", async () => {
		for (const t of ["No files found.", "", "No files found\nmore"]) {
			const ctx = install();
			const decision = accept();
			const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(t), decision);
			assert.strictEqual(out, decision, `text=${JSON.stringify(t)} must not get a hint`);
		}
		const ctx2 = install();
		const mixed = { kind: "accept", content: [{ type: "text", text: EMPTY }, { type: "image", data: "x" }] };
		const out2 = await run(ctx2, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), mixed);
		assert.strictEqual(out2, mixed);
	});
	await ok("18 path/pattern not a string or blank -> untouched", async () => {
		const cases = [
			{ pattern: PATTERN, path: "" },
			{ pattern: PATTERN, path: "   " },
			{ pattern: PATTERN, path: 123 },
			{ pattern: 123, path: OTHER },
			{ pattern: "", path: OTHER },
		];
		for (const args of cases) {
			const ctx = install();
			const decision = accept();
			const out = await run(ctx, execGlob(args), emptyResult(), decision);
			assert.strictEqual(out, decision, `${JSON.stringify(args)} must not get a hint`);
		}
	});

	console.log("[E] waterfall contract and red baseline");
	await ok("19 next() called exactly once per call (hint, no-hint and error paths)", async () => {
		const ctx = install();
		let n = 0;
		const listener = ctx.hooks["tools/post-execute"];
		const inputs = [
			[execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept()],
			[execGlob({ pattern: "*.md", path: OTHER }), emptyResult(), accept()],
			[{ name: "grep", arguments: {} }, emptyResult(), accept()],
		];
		for (const [e, r, d] of inputs) {
			await listener(e, r, async () => { n++; return d; });
		}
		assert.strictEqual(n, inputs.length);
	});
	await ok("20 red baseline: without the plugin input 1 has no hint; with the plugin it does", async () => {
		const ctx = makeCtx(); // host surface only, plugin not applied
		assert.strictEqual(ctx.hooks["tools/post-execute"], undefined, "no listener without the plugin");
		const result = emptyResult();
		const decision = accept();
		assert.ok(!hasHint(decision));
		assert.deepStrictEqual(result.content, [{ type: "text", text: EMPTY }]);
		const out = await run(install(), execGlob({ pattern: PATTERN, path: OTHER }), result, decision);
		assert.ok(hasHint(out), "the installed plugin must add the hint");
	});
	await ok("20b red baseline: OFF=1 output is identical to the no-hook baseline", async () => {
		const result = emptyResult();
		const decision = accept();
		process.env[OFF_ENV] = "1";
		let offOut;
		try {
			offOut = await run(install(), execGlob({ pattern: PATTERN, path: OTHER }), result, decision);
		} finally {
			delete process.env[OFF_ENV];
		}
		assert.strictEqual(offOut, decision);
		assert.deepStrictEqual(offOut.content, undefined);
		assert.deepStrictEqual(result.content, [{ type: "text", text: EMPTY }]);
	});
	await ok("20c the pure judge() agrees with the listener", async () => {
		const { judge } = plugin._internal;
		const yes = judge(execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept(), WS);
		assert.ok(yes && hasHint(yes));
		const no = judge(execGlob({ pattern: FIXED_PATTERN, path: OTHER }), emptyResult(), accept(), WS);
		assert.strictEqual(no, null);
		const noWs = judge(execGlob({ pattern: PATTERN, path: WS }), emptyResult(), accept(), WS);
		assert.strictEqual(noWs, null);
		const noWsUnknown = judge(execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept(), undefined);
		assert.ok(noWsUnknown && hasHint(noWsUnknown), "unknown working directory: only the four criteria apply");
	});

	console.log("[F] hint customization");
	await ok("21 config hintText: the {pattern} placeholder is substituted", async () => {
		const ctx = install({}, { hintText: "custom hint for {pattern}" });
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
		assert.strictEqual(lastBlock(out).text, `custom hint for ${PATTERN}`);
	});
	await ok("22 env text overrides the plugin config", async () => {
		process.env[TEXT_ENV] = "env hint: {pattern}";
		try {
			const ctx = install({}, { hintText: "config hint" });
			const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
			assert.strictEqual(lastBlock(out).text, `env hint: ${PATTERN}`);
		} finally {
			delete process.env[TEXT_ENV];
		}
	});
	await ok("23 custom text without the placeholder is used verbatim", async () => {
		const ctx = install({}, { hintText: "no placeholder here" });
		const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
		assert.strictEqual(lastBlock(out).text, "no placeholder here");
	});
	await ok("24 blank or non-string custom text falls back to the default hint", async () => {
		for (const custom of ["", "   ", 42, null, {}]) {
			const ctx = install({}, { hintText: custom });
			const out = await run(ctx, execGlob({ pattern: PATTERN, path: OTHER }), emptyResult(), accept());
			assert.ok(hasHint(out), `custom=${JSON.stringify(custom)} should fall back to the default`);
			assert.ok(lastBlock(out).text.includes(FIXED_PATTERN), "the default hint must suggest the double-star prefix");
		}
	});

	console.log("[G] real ripgrep check (read-only, temporary directory)");
	await ok("25 multi-segment pattern across directories is empty; the double-star prefix finds the files", async () => {
		const rg = findRg();
		if (!rg) {
			console.log("       (no rg binary found, skipped; the decision logic above is unaffected)");
			return;
		}
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "glob-hint-drill-"));
		try {
			const wsDir = path.join(root, "workspace");
			const otherDir = path.join(root, "other");
			const projectDir = path.join(otherDir, "projects");
			fs.mkdirSync(wsDir, { recursive: true });
			fs.mkdirSync(projectDir, { recursive: true });
			fs.writeFileSync(path.join(projectDir, "a.md"), "x");
			fs.writeFileSync(path.join(projectDir, "b.md"), "y");
			const base = ["--files", "--sort=modified", "--no-ignore", "--hidden"];
			// process working directory = wsDir, path = otherDir: a multi-segment pattern must be empty
			let emptyRc = 0;
			let emptyOut = "";
			try {
				emptyOut = execFileSync(rg, [...base, `--glob=${PATTERN}`, "--", otherDir], { cwd: wsDir, encoding: "utf8" });
			} catch (e) {
				emptyRc = e.status === undefined ? -1 : e.status;
			}
			assert.strictEqual(emptyRc, 1, "rg should exit 1 when nothing matches");
			assert.strictEqual(emptyOut.trim(), "", "multi-segment pattern across directories should be empty");
			const fixed = execFileSync(rg, [...base, `--glob=${FIXED_PATTERN}`, "--", otherDir], { cwd: wsDir, encoding: "utf8" });
			const lines = fixed.split("\n").filter(Boolean);
			assert.strictEqual(lines.length, 2, "the double-star prefix should find 2 files");
			assert.ok(lines.every((l) => l.endsWith(".md")));
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	if (savedOff === undefined) delete process.env[OFF_ENV];
	else process.env[OFF_ENV] = savedOff;
	if (savedText === undefined) delete process.env[TEXT_ENV];
	else process.env[TEXT_ENV] = savedText;

	console.log(`\nchecks: ${pass} passed / ${fails.length} failed`);
	if (fails.length) {
		for (const f of fails) console.log(`  FAIL ${f.name}: ${f.msg}`);
		process.exit(1);
	}
	console.log("all green");
}

// Locate a ripgrep binary: the one shipped with DSH (resolved from the global node_modules root,
// derived from process.execPath) first, then whatever is on PATH. Returns null when none is found.
function findRg() {
	const { createRequire } = require("node:module");
	const globalRoot = path.resolve(path.dirname(process.execPath), "..", "lib", "node_modules");
	const utilRoot = path.join(globalRoot, "@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-util-ripgrep");
	if (fs.existsSync(path.join(utilRoot, "package.json"))) {
		try {
			const m = createRequire(path.join(utilRoot, "package.json"))("@vscode/ripgrep");
			if (m && typeof m.rgPath === "string" && fs.existsSync(m.rgPath)) return m.rgPath;
		} catch {}
	}
	const vendorRoot = path.join(globalRoot, "@deepseek-ai/dsh/node_modules/@vscode");
	try {
		for (const name of fs.readdirSync(vendorRoot)) {
			if (!name.startsWith("ripgrep-")) continue;
			const p = path.join(vendorRoot, name, "bin", "rg");
			if (fs.existsSync(p)) return p;
		}
	} catch {}
	try {
		const p = execFileSync("which", ["rg"], { encoding: "utf8" }).trim();
		return p || null;
	} catch {
		return null;
	}
}

main().catch((e) => {
	console.error("checks aborted: ", e);
	process.exit(1);
});
