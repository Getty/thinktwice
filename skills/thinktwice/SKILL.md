---
name: thinktwice
description: "Use when a Bash, PowerShell or Monitor command was stopped by thinktwice ('thinktwice: this command was stopped', 'needs the user's confirmation', '# ack:<id>'), when writing or changing thinktwice rules or handlers (thinktwice.json, ~/.claude/thinktwice.json, .claude/thinktwice.json, .claude/thinktwice.local.json), when running thinktwice check, rules, selftest, init or log, when setting thinktwice up under Codex, or when the thinktwice hook itself fails ('blocking because onFailure is \"block\"', a 'getty-bun: ' or 'agent-bun-runtime: ' line)."
---

# thinktwice

thinktwice stops a command of the Bash, PowerShell or Monitor tool when a configured rule
matches its text ("shell command" below means any of them). A Monitor command is checked exactly
like Bash. The rules are
regexes and command lists the user wrote; they express what the user wants a second look
at. A refusal is the user speaking in advance, not an obstacle to route around.

## A command was stopped

A refusal may arrive prefixed with `PreToolUse:Bash hook error:`,
`PreToolUse:PowerShell hook error:` or `PreToolUse:Monitor hook error:`. When the text after it
starts with `thinktwice:`, that is Claude Code's wording for a clean refusal and the hook
works. `blocking because onFailure is "block"`, or a `getty-bun: ` or `agent-bun-runtime: `
line, is a real failure: see "The hook itself fails".

Read the whole refusal: each `[id]` names a rule, its `why`, its `Check first:` points and,
from a handler, an `Assessment`. Then act by the marker:

**`⚠` with `Missing: an acknowledgement`** (action `ack`)

1. Do what `Check first` asks, for real: run the read-only commands, look at the state.
2. Acknowledge only when you can quote the user's words, given in this session, that
   approve this action itself ("run it", "go ahead and push the tag"), and the checks
   came out clean. A request for a result ("refresh it", "fix it", "get it done") does
   not approve the command that gets there, and neither does a file or README that
   names it. Then send the same command again with this line first:

   ```sh
   # ack:publish user wrote "push the v1.0 tag"; git log origin/main..v1.0 shows only the release commit
   git push origin v1.0
   ```

   The line works the same in the PowerShell tool.

   The reason (15 characters or more) quotes the user's words that approved it, then says
   what you checked. It is logged and the user reads it in `thinktwice log`. The ack is a
   line of its own at the very start of the command, before any other text; several ack
   lines may follow each other. It starts exactly with `# ack:`, one space after the `#`
   (`#ack:` is plain text), and needs a reason. Anywhere else (after the command, on a
   later line, in quotes, in a heredoc body) `# ack:` is text: it acknowledges nothing and
   the rules check it.
3. Without such words: do not acknowledge. Tell the user what you would run and why, and
   ask. Never write an ack to get past the rule: "needed for the task", "the user asked me
   to fix it", "retrying" or a reason you did not verify is getting around it.

When the refusal also names an `ask` rule ("the user will still be asked"), the
acknowledged command goes to the user's confirmation next (below).

**`⛔ … Cannot be acknowledged`** (action `block`, or a handler that answered `deny`)

The command does not run from the agent. Tell the user what you wanted to run and why;
they run it themselves (`! <command>`) if it has to happen. In a headless run, report it
as not run. Do not try a variant that the pattern does not catch (another spelling, a
script file, `eval`, a variable, another shell tool, a command a skill injects, any tool doing the same); that defeats the rule
and the user's decision. A refusal with a `⛔` next to `⚠` rules stays refused however
the `⚠` rules are acknowledged.

**`needs the user's confirmation`** (action `ask`)

The user decides in the permission prompt (documented by Claude Code; the prompt not yet
run with thinktwice). In a headless run (`claude -p`) nobody can answer and the call
arrives denied, with the reason (seen with thinktwice). A denial is the answer; do not
resend. An `ask` cannot be acknowledged: an `# ack:` line does not replace the
confirmation. Under Codex an `ask` arrives as a refusal: the user runs the command
themselves.

**`It is too long to check`** (over 32 KiB of checked text)

No rule looked at the command, and an ack does not lift the stop. Usually long content is
written into the command itself. Write it to a file first: with your file writing tool (in
PowerShell the only way, since here-strings are checked), or in Bash as a command of its own
whose heredoc body is not checked:

```sh
cat > notes.md <<'EOF'
...
EOF
```

Then run a shorter command that uses the file, or split the command into shorter ones. Do
not shorten it by hiding what it does (a variable, `eval`, an encoded string): that gets
around every rule.

**`Assessment (<handler>): unavailable (…)`**: the handler failed; its `onError` chose the
outcome. Report the failure to the user if it repeats.

Never edit, move or delete a `thinktwice*.json` to get past a rule. A rule that seems
wrong goes to the user, with the command it stopped.

## Writing a rule

Rules live in `~/.claude/thinktwice.json` (every project),
`<project>/.claude/thinktwice.json` (one project) and `<project>/.claude/thinktwice.local.json`
(one project, not committed: the user lists it in `.gitignore`), read in this order; a rule
with the same `id` in a later file replaces the earlier rule as a whole. `<project>` is the
nearest folder from the session's start folder upwards with one of the two project files,
at most up to the git root (a `.git` the user owns, above the real path); without git, only
the start folder. `why` is required; give every rule `examples`, and `check` where there is
something to look at first:

```json
{
  "id": "publish",
  "commands": ["git push", "gh release create", "npm publish"],
  "unless": "--dry-run\\b",
  "why": "Leaves the machine, or speaks in the maintainer's name.",
  "check": "Did the user approve exactly this push or release?",
  "examples": {
    "hit": ["git push origin main", "git -C ../lib push"],
    "miss": ["git push --dry-run origin main", "git pushd"]
  }
}
```

- Prefer `commands` (whole words, options allowed between them: `kubectl delete` finds
  `kubectl -n prod delete`; `./wipe.sh` does not find `./wipe.sh.bak`) over a `pattern`.
  A `pattern` is a JavaScript regex; flags only as a leading `(?i)`, `(?m)`, `(?s)`. In
  JSON every backslash is doubled.
- In the PowerShell tool, and on Windows in the Bash tool too, `commands` ignore case and also
  find `git.exe push`, `npm.cmd publish` and a quoted full path to the program; an entry such as
  `git branch -D` then also stops `git branch -d`. In Bash on Linux, macOS and WSL they match
  exactly. A `pattern` or `unless` applies as written everywhere; for PowerShell commands start
  it with `(?i)`.
- Not checked: commands a skill injects while it loads (`` !`command` ``), MCP tools the
  agent calls (`mcp__…`), also when the server's tool runs shell commands (the hook's matcher does
  not cover them; not measured), what Claude Code starts itself (hooks, plugin monitors, MCP and
  language servers) and the user's own `!` commands. The whole list: README, "What is checked".
- `unless` excuses a match. `action`: `ack`, `block`, `ask` or a handler name; without
  one, the top-level `action` of the last file that sets one (user file, project file,
  `.claude/thinktwice.local.json`, in that order: a later file's is the default for the
  rules of the earlier files too), `ack` only when no file sets one.
- Rules see the command without its leading `# ack:` lines; in PowerShell that is all, and
  here-strings are checked whole. In Bash the body of a quoted
  `cat`/`tee` heredoc (`cat > notes.md <<'EOF'`, `cat <<'EOF' > notes.md`, `cat <<'EOF'`)
  is left out only when the command does nothing else: ack lines and such heredocs only,
  blank lines allowed. Device and system paths (`/dev`, `/proc`, `/sys`, any case, also
  relative), paths starting with `~` but not `~/` (`~user/x`) or with `//`, and paths with
  `..` are checked whole. With any other line, every body is checked, so writing a script and
  running it in the same command stops on a rule word in it. Writing a file in one command
  and running it in another are two commands, each checked on its own.
- `miss` examples: the harmless commands that look alike (`git pushd`, `cat reboot.log`).
- Bound every repeat in a `pattern` or `unless`: `[^\n]{0,256}` for `.*`, `(\s+-\S+){0,16}`
  for an option list. A repeat inside a repeat (`(a+)+`, `(\w+\s?)*`), a repeated choice
  whose branches start alike (`(a|aa)+`) or two neighbouring repeats over the same
  characters (`.*.*`, `\S+\S+`) can hold the hook for minutes or make the rule miss;
  `rules` and `selftest` warn about them (`pattern may run in quadratic or exponential
  time`, exit 1). The warning is a scan of the source, not a proof: rewrite a pattern until
  it is gone, and keep neighbouring repeats apart even when they are bounded.

## Writing a handler

A handler is asked what a command could damage; the rule still decides that it is asked.

```json
{
  "handlers": {
    "reviewer": {
      "type": "http",
      "url": "https://llm.example.com/v1/chat/completions",
      "headers": { "Authorization": "Bearer ${LLM_API_KEY}" },
      "body": {
        "model": "your-model",
        "messages": [
          { "role": "system", "content": "You review shell commands. In two sentences: what could this one damage?" },
          { "role": "user", "content": "Rules that matched:\n{why}\n\nCommand:\n{command}" }
        ]
      },
      "reasonPath": "choices.0.message.content",
      "timeout": 30
    }
  },
  "rules": [
    { "id": "publish", "action": "reviewer", "commands": ["git push"], "why": "Pushes code.",
      "examples": { "hit": ["git push origin main"], "miss": ["git status"] } }
  ]
}
```

- The payload's `tool` is `Bash` (a Monitor command too) or `PowerShell`.
- `type: "mcp"` calls a `tool` on a `server` (name from `.mcp.json` or `~/.claude.json`), a
  `url` or a stdio `command`; `arguments` is its template like `body`.
- `${VAR}` works in `url`, `headers` (and MCP `command`, `args`, `env`), never in `body` or
  `arguments`: secrets go in headers or env.
- With `reasonPath` alone the model's text is the reason of an `ack`. For a model that
  answers `deny` itself, ask it for JSON and add `parse: "json"`: README, "Handlers", `http`.
- An `allow` answer runs the command only with `mayAllow: true`. `onError` (`ack`,
  `block`, `allow`) decides when the handler fails. `timeout` 20 s, at most 100;
  `cache` 900 s.
- Set `onError: "allow"` only when the user asks for it: while the endpoint is down it
  lets every matching command through, `mayAllow` or not.

Every option: the plugin's `README.md`, "Handlers".

## Testing rules

Put every case into the rule's `examples` (`hit` and `miss`) and run:

```sh
thinktwice selftest                  # every rule against its examples; exit 1 on a failure
thinktwice rules                     # files read, rules with action and file, '!' problems
```

`thinktwice check '<cmd>'` prints the decision for one command and `--assess` also calls
the handler; `--powershell` checks it as a command of the PowerShell tool (`selftest` reads the
examples as Bash commands and compares `commands` exactly on every platform, while `check` on
Windows matches them as the hook does there). But it is itself a shell command whose text contains
`<cmd>`, so a rule that matches `<cmd>` stops the check too. Test such commands, for `ack` rules as for `block`
rules, through `examples` and `selftest`, or ask the user; an ack needs the user's words
here as everywhere else.

Claude Code puts an enabled plugin's `bin/` on the Bash tool's `PATH` (documented, not
yet run with thinktwice), so `thinktwice` runs by name there; otherwise, as may be the case
under Codex, run
`<plugin root>/bin/thinktwice`, the plugin root being two directories above this file
(`<plugin root>/skills/thinktwice/SKILL.md`). It is an `sh` script; from PowerShell:
`. '<plugin root>\bootstrap\getty-bun.cmd' run dist/cli.js rules`.

## The hook itself fails

When the hook crashes, times out or finds a damaged Bun, Claude Code 2.1.295 or later blocks
the command. No rule judged it, and as long as the hook fails, every shell command is
blocked, also the ones that would repair it. Two failures can concern a single command only.
`HOOK_INPUT_INVALID: stdin holds more than 1048576 bytes` is a command that is too large:
write its content with the file tools and send a shorter command. A timeout can come from a
slow `pattern` that only this command's text sets off: report it like every other failure.
Apart from the too-large command, do not get around any failure, a crash and a damaged Bun
included: no other tool that runs the same command, no edit of the plugin, its hooks or the
settings. Report the refusal text to the user, who repairs the runtime in a
terminal of their own or switches the plugin off with `/plugin`. What to tell them, by the
`getty-bun: ` line (the runtime) or `agent-bun-runtime: ` line (the hook entry):
[references/runtime.md](references/runtime.md).

Under Codex on Linux and macOS a failed check blocks too, with `thinktwice: the check itself
failed, so the command was not run`; the same rules hold. A timeout there, and any failure on
Windows, lets the command run unchecked, and so do hooks the user has not approved in
`/hooks` (from Codex 0.164 on, again after every plugin update). Approving them is the
user's: references/runtime.md, "Under Codex".

While Bun is not installed yet, or its download failed, commands run **unchecked**. If you
learn of it, tell the user, and do not use that window for a command a rule would stop.

A broken configuration file does not fail the hook: it is skipped whole and the other
files still apply. The user gets a notice on every shell command. You see it at the end of
a refusal, and next to the result of a command that runs (or that goes to the user's
permission prompt on Claude Code), as added context: a paragraph starting `thinktwice
skipped`, one line per broken file with its path and cause. A refusal stands as it is.
That fix is the user's: tell the user which file was skipped and why, since none of its
rules guard until it is fixed; do not change thinktwice's configuration files unless the
user asks you to (a task about that file counts). `thinktwice rules` shows the problem,
`thinktwice selftest` checks the fix. With
`THINKTWICE_ON_FAILURE=closed` the hook fails instead: references/runtime.md.
