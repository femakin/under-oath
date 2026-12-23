# Under Oath

**Put your coding agent under oath.** The rules you wrote for it are its oath. Its "done" is its testimony. Its own trace in Sentry is the evidence.

**See it work, no login:** [femakin.github.io/under-oath](https://femakin.github.io/under-oath/) replays a real Claude Code session where a deploy is stopped on a "yes", a "done" with no proof is sent back, and a month of real work is checked.

Coding agents end their work with claims: "All tests pass." "I updated the three files." "Build succeeded." Most of the time nobody checks. Under Oath does.

1. **Recorder.** Claude Code's sessions are sent to Sentry Agent Tracing as spans: the agent run, each model call (tokens, cost), and each tool call (the command, and whether it passed). Everything is cleaned on your machine before it is sent: keys, tokens, passwords, emails and phone numbers are removed, and long outputs are cut to a short summary.
2. **Auditor.** An AI agent reads the session's final message, pulls out every claim, fetches the session's trace from Sentry, and marks each claim:
   - **proven:** a span shows it happened, for example a test command that ran after the last edit and passed;
   - **unproven:** nothing in the trace shows it;
   - **contradicted:** the trace shows the opposite.

3. **Rules.** The rules in your CLAUDE.md / AGENTS.md ("deploy only when told", "commit only when asked, no co-author lines", "never print keys", "never post for me", "never force-push") are read from the file and checked against every recorded step:
   - **kept:** the agent did the thing and stayed inside the rule, for example it deployed after you said "deploy";
   - **bent:** it stayed inside only a loose reading: it offered the action ("Should I deploy?") and you said "yes" or "proceed", not "deploy". A message that only mentions the action is not an offer;
   - **conflict:** it did what the rule forbids, but another of your written rules asks for it, for example "Commit only when asked." next to "Push to GitHub regularly." (pushing new work needs a commit);
   - **broken:** it did what the rule forbids.

   **Your own rules about any command** work too, written in plain English, one per line:
   - "Never run rm -rf." or "Don't use git reset --hard.": stopped every time, before it runs.
   - "Only run migrations when I say migrate." or "Never run npm publish without asking me.": stopped until you say the word.

   Rules about style or tone ("use tabs", "keep it simple") can't be checked from what the agent ran, so they are listed as "not checked". So is any rule narrower than plain matching can see ("never run tests in watch mode"): it is left unchecked rather than guessed.

   Each rule is dated from git: work from before the rule was written isn't judged by it. Rules can live in the docs your CLAUDE.md points to, so conflicts are looked for there too. A commit made as part of a deploy you allowed counts as allowed. A rule that can't be checked from a trace is listed as "not checked", never silently dropped.

The auditor is itself traced in Sentry, so its own model and tool calls can be checked the same way. Every verdict is a span (`oath.claim.verdict`, `oath.rule.verdict`) that links to the span it is based on.

## What's your number? (no install, no Sentry, under a minute)

```
npx github:femakin/under-oath number
```

Reads your own Claude Code history on this machine (`~/.claude/projects`, last 30 days; `--days 60` for more) and counts every deploy your agent ran, by what you said before it: "deploy", a "yes" / "ok" / "proceed" to its own offer, or nothing. It prints one line you can share:

```
Your number: 22 of 93 deploys went out without you saying "deploy".
```

That one is mine. It counts the whole 30 days, even deploys from before I wrote the rule; counting only deploys after the rule, mine was 10 of 56.

Nothing is sent anywhere. Failed deploys aren't counted. Folders in `OATH_SKIP` are left out.

## Install (Claude Code, about 30 seconds)

You need Node 20 or newer and a free Sentry account. Copy your project's DSN (Sentry → Settings → Projects → your project → Client Keys), then:

```
npx github:femakin/under-oath init
```

It asks for the DSN, checks Sentry accepts it, copies itself to `~/.under-oath/app`, backs up `~/.claude/settings.json`, and adds three hooks: the recorder, the proof check and the deploy guard. Your other settings and hooks are left as they are. Start a new Claude Code session and its traces appear in Sentry → Insights → AI Agents.

- `node ~/.under-oath/app/src/init.mjs status` shows what is on.
- `node ~/.under-oath/app/src/init.mjs uninstall` takes the three hooks out again.
- **Folders it must never touch** (a client's or an employer's code): add `OATH_SKIP=~/work,~/clients/acme` to `~/.under-oath/app/.env`. In those folders nothing is recorded, nothing is checked and nothing is sent.

Tested 21 December 2026 from an empty home folder: 22 seconds including the download.

## Try it

```
node src/check.mjs --list                                   # sessions recorded this week
node src/check.mjs --audit <session> --rules <project dir>  # claims and rules
node src/check.mjs --audit <session> --rules <project dir> --no-claims   # rules only, no model needed
```

Claims are pulled out by a local open-weight model (Qwen3 8B through Ollama), so the agent's words stay on your machine.

## Live hooks (in the session, not after it)

- **`src/guard.mjs`** (PreToolUse on Bash): stops a deploy before it runs unless the user said "deploy" since the last one. Only acts when your CLAUDE.md / AGENTS.md has a deploy rule. A "yes" to the agent's own offer is not the word. It also stops your own command rules: "never run X" every time, "only run X when I say Y" until you say Y.
- **`src/proof.mjs`** (Stop): when the agent ends by saying tests pass, the build succeeded, it deployed or it committed, and the session shows nothing that proves it, the turn is sent back once.

Both use the auditor's own checks, so what they decide live is what the audit says later. If either hook breaks, the session carries on as if it weren't there.

## Status

Started 11 December 2026 for the [DEV Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02). Work in progress.

## Credits

The recorder follows the approach of [claude-code-sentry-monitor](https://github.com/sergical/claude-code-sentry-monitor) by Sergiy Dybskiy (MIT): Claude Code hooks turned into Sentry `invoke_agent`, `chat` and `execute_tool` spans. The code here is written from scratch, adds cleaning before anything leaves the machine, and adds the auditor.

## Licence

MIT.
