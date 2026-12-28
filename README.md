# dsh-glob-hint

A small DSH plugin. When the `glob` tool answers `No files found` for a multi-segment pattern
(a pattern that contains `/`) while `path` points somewhere outside the session working directory,
the plugin appends one hint sentence after the original result. It never re-runs the tool, never
changes the arguments, and never touches non-empty results.

## Why

The `glob` tool of `@deepseek-ai/dsh-tool-fs-search` runs roughly:

```
rg --files --glob=<pattern> ... -- <path>
```

with the process working directory pinned to the session working directory. ripgrep resolves a
pattern that contains `/` against the process working directory; `path` is only the traversal root.
So when `path` is not the working directory, a multi-segment pattern always comes back empty — even
when the files exist. A pattern without `/` is not affected.

Workaround: prefix the pattern with a leading double-star segment. With the working directory set to
`/work/workspace` and `path` set to `/work/other`:

```
pattern "projects/*.md"     ->  No files found
pattern "**/projects/*.md"  ->  the files under /work/other
```

This plugin does not change that behaviour. It only makes the empty result visible.

## Install

Install the package into the profile directory your DSH composition loads from (or point the
composition at a local checkout):

### From source (currently available)

```
dsh plugin --profile web add git+https://github.com/dearbld/dsh-glob-hint.git
```

The spec is the GitHub repository address. DSH runs pnpm in the profile directory to fetch the package from git and checks the package's bundle declaration.

### From npm (not yet published)

```
npm install dsh-glob-hint
```

This package is not on npm yet; use the source install above. The command will work once the package is published to the npm registry.

Then declare it as a host-level plugin in your composition, for example in a patch file:

```yaml
- insert:
    - id: dsh-glob-hint
      name: dsh-glob-hint
```

`name` can also be the absolute path of the checkout's `index.cjs`. Restart DSH so the plugin code
is loaded.

## Configuration

| Option | Where | Default | Meaning |
| --- | --- | --- | --- |
| `hintText` | plugin config | built-in English hint | Custom hint text. `{pattern}` is replaced with the actual pattern; a text without the placeholder is used verbatim. Blank text is treated as unset. |
| `DSH_GLOB_HINT_TEXT` | environment | — | Same as `hintText`, takes precedence over the plugin config. Read on every call. |
| `DSH_GLOB_HINT_OFF` | environment | — | `1` disables the plugin. Only the exact string `1` counts. Read on every call. |

The built-in hint is:

```
[hint] An empty result does not necessarily mean there are no files: a pattern that contains "/" is resolved against the session working directory, while `path` only decides where the search starts. To match under `path`, retry with the pattern `**/{pattern}`; or list the target with `ls` first.
```

## Behaviour

The plugin hooks `tools/post-execute` (waterfall). It awaits `next()` first and inspects only the
final decision, so downstream hooks keep priority.

A hint is appended only when all of these hold:

1. `exec.name === "glob"`;
2. the decision is `accept`, carries no own `value`, and its text trims to exactly `No files found`
   (content is read from `decision.content`, falling back to `result.content`);
3. `exec.arguments.path` is a non-empty string;
4. `exec.arguments.pattern` contains `/` and does not already start with a double-star segment.

Plus one extra rule when the session working directory is known: a `path` that resolves to the
working directory itself is a genuine empty result and is left alone. When the working directory
cannot be resolved, this extra rule is skipped.

Appending means `{ ...decision, content: [...originalBlocks, { type: "text", text: hint }] }` — the
original blocks are untouched and the other decision fields are preserved. Anything unexpected,
including an internal error, returns the original decision unchanged.

## Security

The plugin only appends one sentence to the result text when the criteria above are met; it reads no
files, starts no processes, makes no network calls, and changes nothing else about the decision.

## Tests

```
node tests/drill.cjs
```

The checks are offline and use no machine-specific paths. The last check runs real ripgrep in a
temporary directory to confirm the root cause and the workaround; it is skipped when no `rg` binary
is found.

## License

MIT
