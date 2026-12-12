# The Conway Automaton, inside ClipForge

## What the automaton is

Conway Research's [automaton](https://github.com/Conway-Research/automaton) is not
a library. It is a whole agent runtime of its own:

- a loop of **think → act → observe → repeat**, that runs whether anyone is
  watching or not;
- an **Ethereum wallet** and an on-chain identity (ERC-8004);
- **credits bought with USDC** (x402) and four survival tiers — when the
  balance runs out the agent stops;
- a **heartbeat daemon** that keeps scheduled work going between turns;
- **self-modification** — it edits its own source while running, audit-logged
  and git-versioned;
- **self-replication** — it spins up children, funds their wallets and writes
  their genesis prompt;
- a written **constitution** (three laws) that every child inherits;
- MIT licensed, ~67 500 lines of TypeScript.

It is a serious piece of engineering, and it is worth reading on its own terms.

## What ClipForge took — and what it left

**Taken: the general harness.** The worker loop at the heart of it, with its own
tool set (`exec`, `read_file`, `write_file`, `task_done`) and, more importantly,
its own **policy rules**: command safety (a list of forbidden shell patterns),
path protection (no reading sensitive files, no writing outside the workspace)
and injection defence (tool results are sanitised before they go back to the
model).

**Left: everything else.** No wallet, no on-chain identity, no crypto, no Conway
Cloud, no heartbeat, no self-replication, no self-modification.

The reason is simple. ClipForge is a video studio. A studio agent that owns a
wallet can spend money; a studio agent that can edit its own source can
quietly change what it does. Neither is needed to cut a video. The harness —
the part that actually does the work — is the part that is safe to borrow.

## How it is wired

| Piece | Where | What it does |
|---|---|---|
| The fetch | `scripts/fetch-automaton.mjs` | clones the automaton into `vendor/automaton`, installs it, builds it |
| The bridge | `apps/automaton-bridge/src/run.mjs` | runs one task through the automaton's harness and answers with JSON |
| The tools | `apps/rust/src/api/automaton.rs` | `automaton_status` and `automaton_run`, for the studio agent |

```bash
npm run automaton:fetch     # clone + install + build
npm run api:automaton       # 11 probes, with real calls
```

**It is off until you turn it on.** The two tools only appear in the model's
tool list when `CLIPFORGE_AUTOMATON_BRIDGE` points at the bridge. Without that
variable nothing changes at all — the agent never sees the tools, and the API
never spawns anything.

```bash
CLIPFORGE_AUTOMATON_BRIDGE=/path/to/ClipForge-Studio/apps/automaton-bridge/src/run.mjs
CLIPFORGE_AUTOMATON_TIMEOUT_MS=120000
AUTOMATON_ROOT=/path/to/vendor/automaton
AUTOMATON_HOME=~/.automaton
AUTOMATON_LLM_BASE_URL=https://api.openai.com/v1
AUTOMATON_LLM_API_KEY=sk-…
AUTOMATON_LLM_MODEL=gpt-4o-mini
```

The model the automaton uses is **separate** from ClipForge's own model. It can
be the same one, a cheaper one, or a local Ollama — the point is that the
automaton is a separate worker with its own budget.

## The safety model

- **A separate process.** The bridge is a child process. It cannot take the API
  down, and the API kills it when the timeout runs out.
- **It never reaches Conway Cloud.** The bridge's Conway client throws on every
  call, so every tool falls back to the local shell and the local disk. No
  wallet is created, no key is provisioned, nothing is registered on-chain, no
  money moves.
- **A zero identity.** Every identity field is the zero address. There is
  nothing to sign with and nothing to spend.
- **A workspace per task.** Each task gets its own directory under
  `AUTOMATON_HOME/workspace/<id>`, created mode 0700. The automaton's own path
  protection stops it writing outside that directory, and its command safety
  stops it running the forbidden patterns.
- **A read-only studio.** The automaton has a shell and files of its own. It
  cannot call the studio's API and it cannot touch the database — the only way
  back into ClipForge is the answer it returns.

## Proving it

```bash
npm run api:automaton
```

Eleven probes, all with real calls:

- the studio agent is **offered** the automaton tools when it is wired in, and
  **not offered** them when it is not;
- it hands a job over and gets the answer back;
- the automaton is asked for **its own** tool set, and really runs its own shell
  — the answer contains what the command printed, not a canned reply;
- the automaton reports its own state;
- an automaton that is not installed says so, in plain words.

## What is still third-party

The automaton is Conway's code, fetched at install time and never committed to
this repository. It is MIT licensed. It is a moving target: `npm run
automaton:fetch` gets whatever is on `main` that day, so pin it if you care
about what you are running:

```bash
AUTOMATON_REPO=https://github.com/Conway-Research/automaton.git \
  npm run automaton:fetch
```

Everything above was measured on the build box (Debian 12, 2 vCPU, 3 GB RAM):
the automaton's own `tsc --noEmit` and `tsc` build are clean, and one task
through the bridge takes about 200 ms against a mock model.

