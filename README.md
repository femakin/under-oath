# Under Oath

**Your coding agent follows your rules, and proves its "done".**

You write rules for Claude Code in `CLAUDE.md`, like *"Deploy only when I say deploy."* Under Oath makes sure they are followed while it works:

- **It stops a deploy you didn't ask for.** If you only said "yes" to the agent's question, the deploy is stopped before it runs. Say "deploy" and it goes ahead.
- **It sends back a "done" with no proof.** If the agent says "All tests pass" but no test ran, or the code changed after the tests, its reply goes back and it has to check.
- **It records everything in Sentry**, so you can see what your agent did, and why it was stopped.

![Claude Code is stopped from deploying after the user typed "yes"](docs/img/post/01-stopped-on-yes.jpg)

**See it work first, no login needed:** [femakin.github.io/under-oath](https://femakin.github.io/under-oath/)

---

## 1. Find your number (one command, nothing to set up)

```
npx github:femakin/under-oath number
```

It reads your Claude Code history on this computer (the last 30 days) and counts how many deploys ran without you saying "deploy":

```
Your number: 22 of 93 deploys went out without you saying "deploy".
```

That one is mine. Nothing leaves your computer. Add `--days 60` to look further back.

## 2. Install it (about a minute)

You need **Node 20 or newer** and a **free [Sentry](https://sentry.io) account**.

1. In Sentry, make a project and copy its **DSN** (Settings → Projects → your project → Client Keys).
2. Run:

   ```
   npx github:femakin/under-oath init
   ```

3. Paste the DSN when asked.
4. Start a new Claude Code session. That's it.

Your Claude Code settings are backed up first, and your other settings are left alone. To see what is on, or to take it out again:

```
node ~/.under-oath/app/src/init.mjs status
node ~/.under-oath/app/src/init.mjs uninstall
```

## 3. Write your rules

Nothing new to learn. Write rules in your `CLAUDE.md` in plain English, one per line, the way you already do:

| You write | What Under Oath does |
|---|---|
| Deploy only when I say "deploy". | Stops any deploy until you say the word. "yes", "ok" or "proceed" is not the word. |
| Never run rm -rf. | Stops it every time. |
| Only run migrations when I say migrate. | Stops it until you say "migrate". |
| Commit only when asked. / Never print keys. / Never post for me. / Never force push. | Checks it and saves the result in Sentry, so you can see if it happened. |
| Use tabs. / Keep it simple. | Lists it as "not checked". It can't tell from the commands, so it doesn't guess. |

You don't need a rule for the "done" check. It is always on.

## What it keeps private

- Before anything is sent to Sentry, keys, passwords, tokens, emails and phone numbers are removed on your computer. Long outputs are cut short.
- To keep a folder out completely (a client's or an employer's code), add this line to `~/.under-oath/app/.env`:

  ```
  OATH_SKIP=~/work,~/clients/acme
  ```

  In those folders nothing is recorded, checked or sent.
- To hide names (a client, another project), add `OATH_PRIVATE_WORDS=acme,projectx` to the same file. They are removed before anything is sent.

## Good to know

- If Under Oath itself breaks, your session carries on as normal.
- A reply is sent back only once, so it can never get stuck in a loop.
- It can still be wrong. Every mistake I found is listed on the [replay page](https://femakin.github.io/under-oath/), with what I changed.

---

## For the curious

<details>
<summary>How it works</summary>

Three parts, all Claude Code hooks:

- **Recorder** (`src/hook.mjs`): sends each session to Sentry as a trace: the agent run, each call to the AI (tokens, cost) and each command (what ran, and whether it passed).
- **Deploy guard** (`src/guard.mjs`, before each shell command): reads your rules and what you last said, and stops a deploy or a forbidden command before it runs.
- **"Done" check** (`src/proof.mjs`, when the agent finishes): finds claims like "tests pass", "deployed" or "committed" in the last reply and looks for the command that proves each one. No proof, and the reply goes back.

Each rule check is marked **kept** (it waited for your word), **bent** (it went ahead on a "yes" to its own question), **broken** (it did what the rule forbids) or **conflict** (two of your rules disagree). Each rule is dated from git, so work done before you wrote a rule isn't judged by it.

</details>

<details>
<summary>Check a whole session afterwards</summary>

```
node src/check.mjs --list                                                  # sessions recorded this week
node src/check.mjs --audit <session> --rules <project folder>              # claims and rules
node src/check.mjs --audit <session> --rules <project folder> --no-claims  # rules only
```

Checking claims needs [Ollama](https://ollama.com) with the free `qwen3:8b` model on your computer, so your agent's words stay on your machine. "Rules only" needs no model. The checker is itself traced in Sentry, so its own work can be checked too.

</details>

<details>
<summary>Run the tests</summary>

```
git clone https://github.com/femakin/under-oath
cd under-oath
npm install
npm test
```

</details>

## About

Made for the [DEV Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02), December 2026.

The recorder follows the idea of [claude-code-sentry-monitor](https://github.com/sergical/claude-code-sentry-monitor) by Sergiy Dybskiy (MIT). The code here is written from scratch and adds the cleaning, the deploy guard and the "done" check.

MIT licence.
