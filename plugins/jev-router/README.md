# jev-router

A Claude Code mod that does one thing at every prompt: it asks TypeSafe Jev whether each Claude model tier, at each reasoning effort, can do the work, costs every pair (cache rebuild and output included) and applies the cheapest one Jev judges able to each main request through `turn.step`. Jev sees the request, short excerpts of the recent conversation, the conversation size, what each tier is known to hold and a summary of the work at hand. You do not choose anything per message.

During the task it also gives Claude a general-purpose decision tool, with system instructions to automatically submit eligible assistant-owned judgments to Jev (see [Automatic decisions during a task](#automatic-decisions-during-a-task)). That feature is independent of model routing.

The facts the router reasons with (prices, what each tier and effort is described as, the wording of the question to Jev) can be refreshed from Anthropic's own pages without a release: see [Model facts and refreshing them](#model-facts-and-refreshing-them).

Release installation: `/plugin install jev-router --marketplace DarkisuSu/Jev-Claude-Router#main`. Unreleased changes are tested from the local `development` checkout.

**What changed in 0.8.0.** Skill routing (the skill index, the gate, `/jev-skills`, `/jev-index`), saved tools (`save_tool`, `/jev-tool`) and the experimental escalation were removed: the router now only chooses model and effort, and the decision tool stays. Settings from those features that are still stored are ignored without an error, and the status page lists them once. Saved-tool lists left in the store by earlier versions are dropped by `/jev-data clear learned`; script files an assistant saved were never touched by this and stay where they are.

**The status line** names what was chosen, for example `jev: model sonnet/high` (a Jev error adds `Jev error: <reason>`). While nothing can work, the line says why instead: `not working: no TypeSafe API key (set it in /plugin)` or `not working: router disabled in settings`. The same line is added to the conversation as a notice the model does not read, unless `chat_notice` is off.

## Automatic decisions during a task

With `Decision · Automatic decisions` on (default), a TypeSafe key configured and the router enabled, the plugin registers `mcp__jev-router__decide` as an upfront tool and adds a stable system-prompt section whenever that tool is offered. No separate Skill activation is needed. The instructions remain available during tool loops and are composed again after compaction. A subagent gets them only if its prompt offers the tool.

Claude determines whether a decision is within its delegated authority, gathers the relevant evidence and formulates narrow typed questions. It sends `decision_owner`, an `authority` description, a `state` object (goals, constraints, facts and unknowns), and `questions` keyed by simple ids. Each question asks one thing:

| Type | Input | Result |
|---|---|---|
| `choice` | 2–255 task-specific option ids and descriptions | Selected option, probabilities and confidence |
| `noul` | One yes/no proposition, optionally with true/false descriptions | Probability that it is true |
| `score` | 2–10 concrete ordered levels for one dimension | Probability-weighted score, probabilities, confidence and level legend |

These are the [TypeSafe primitives](https://docs.typesafe.ai/primitives). The tool accepts 1–16 independent questions per call, with a shared state, and a maximum input length of 20000 characters. It rejects oversized input rather than silently cutting off evidence. It uses the existing secure API key, `jev_model` and `timeout_ms`; each invocation makes one separate request to `api.typesafe.ai`. It executes no actions.

**User decisions stay with the user.** The instructions exclude user-reserved judgments, preferences, unresolved requirements, consent and authorization, and tell Claude to honor explicit choices directly. A call marked `decision_owner: user` returns `requires_user` before any network request. Ownership is declared by Claude; the plugin cannot independently prove that a question belongs to the assistant. Jev's answers grant no permission and do not override user instructions or execution permissions.

**Results and failures.** The plugin validates answer types, supplied option membership, probability ranges/distributions and score consistency. It returns `decided` or `uncertain`, retaining the typed answers. The configurable `decision_confidence_threshold` defaults to 0.6: Choice/Score use confidence, while Noul uses the probability of its likelier yes/no outcome (an exact 0.5 remains uncertain). This is a starting point, not a measured optimum or guarantee of correctness. Invalid input returns `invalid_request`; disabled routing, a missing key, an HTTP error, timeout or malformed answer returns `unavailable`, with no invented decision. Claude is instructed to gather evidence or reason further for uncertainty, and use its own judgment within its delegated scope when Jev is unavailable. It asks the user when their input or decision is required, and never loops on an unchanged question.

**Information sent.** Claude explicitly supplies relevant evidence; the plugin does not read files or attach the transcript on behalf of this tool. Common credential fields and credential patterns, including the configured key, are redacted on a best-effort basis throughout state, authority and question descriptions. `jev_context_enabled` controls the existing prompt-time excerpts, not this explicitly supplied decision state. Decision logs hold only outcome, question/uncertainty counts, threshold and duration; they contain no state, authority, questions, option ids or answers.

**The `ask-jev` skill.** The plugin ships the skill `jev-router:ask-jev`. It tells Claude it **may** hand a narrow decision within its own authority to Jev (a Choice, a yes/no probability or a Score), including whether a step belongs to the task the user asked for. It is a suggestion: no tool is required before another and no call is refused. The skill costs one short entry in Claude's skill listing.

**Controls and limits.** Turn this feature off in the settings page or with `/jev-model set decision_routing false`; restore it with `true` and reload the plugin if its tool is not yet listed. Set the threshold with `/jev-model set decision_confidence_threshold <value>` (0.5–1). Model routing keeps its own controls; model `dry-run` applies only to model rewriting, so decision calls still contact Jev. Asking Jev depends on Claude following the system instructions or the `ask-jev` skill (where a host or an organization's managed settings do not pass the `prompt.*` events on, only the tool description and the skill reach Claude): mods cannot observe every internal reasoning decision, so the feature does not guarantee every eligible decision is submitted. The tests verify the interface and hooks with mocked Jev replies, not real-model adherence or judgment quality.

## Model routing

### What Jev is asked

Jev judges one thing per question: whether a tier at an effort can do the work. The router does the cost arithmetic and picks. All the questions go in one request, so model routing costs one Jev call per message.

**How a tier and an effort are described to Jev** follows Anthropic's guidance for Claude Code ("Claude model and effort level in Claude Code"): the model is how capable, the effort is how thorough. A larger tier is for subtle bugs, unfamiliar domains, architecture decisions and ambiguous work; a smaller one is for precisely described edits, mechanical changes and routine work, where it is also cheaper. Effort covers all the work, not only the thinking: how much is read, how much is checked, how far it goes before it reports back. The state carries one short text (`routing_context.judging`) that says so, and the default descriptions of the three tiers and five efforts are worded that way (change them with `/jev-model set model_<tier>` and `effort_<level>`). The wording was tuned against the real Jev: a precisely described rename must still rate feasible for the smallest tier at low effort, and a cross-layer design question must not, which a longer text or a low effort described as "would rather ask for more context" broke. **Fable.** The article names a tier above Opus, the most capable and the most expensive, saved for work the others cannot finish at any effort. The Model row lists it at initialization (`fable`, `fable[1m]`), so the router sees it, but it is routed only when `Route to Fable` (`fable_routing`) is on, and that is off by default: on some accounts it needs usage credits beyond a subscription (here it answers "Fable 5.1 requires usage credits"), and the router could not tell. Off, it is never asked about, probed or used, and `/jev-model probe` says so. On, it is a fourth tier like the others: asked about, probed on first use and ordered last. Its price is not in the router's table (and no other tier's price can stand in for it), so its cost is unknown unless a refresh or `/jev-model facts price` supplies one, and an unknown cost sorts after every known one: Fable runs only when no cheaper pair is judged able.

**A probe that taught nothing is not repeated every session.** The first message of a session waits (up to `probe_wait_ms`) for the probes it starts. A family that was probed and has not taught its id is not probed again for 24 hours when other families are routable, so one that cannot answer here cannot hold every session's first message for the whole wait (`/jev-model probe` still tries it, and `/jev-data clear learned` forgets the memory).

**An effort never costs less than a lower one.** The output per effort is the median of what requests at that effort wrote, and the medians mix tasks of different sizes: xhigh could come out lower than medium and win as the "cheapest" pair. Each effort's median is now held up to the highest of the lower efforts', so a higher effort is never the saving.

| Question | Type | Judges |
|---|---|---|
| `feasible::<tier>::<effort>` | Noul, one per routable tier and effort (up to 15) | Whether that tier at that effort can reliably complete the request, apart from cost |

A tier is asked about only when it can be routed to: Claude Code lists it, it has not failed in this session, and it is the current model or its full id has been learned with known effort support.

The state carries:

- `request`: the prompt (first `max_prompt_chars` characters).
- `recent_context`: short excerpts of recent user and assistant messages, for follow-ups such as "continue" (see [Recent context](#recent-context)).
- `routing_context`: the current model, the conversation size and what each tier is known to hold (see [Context size](#context-size)), and the last attempt's failure counts. It holds no costs: cost is not Jev's to judge.

Tier and effort descriptions are part of each question. They have defaults and can be changed with `/jev-model set`. The tier descriptions say what each tier **can do** (Sonnet can do what Haiku can and more; Opus can do what the smaller tiers can and also the hardest work), not which work it is reserved for: an earlier wording described each tier's niche, and Jev then rated Opus below Sonnet in nearly every round (Opus was rated able in 13 of 103 rounds, Sonnet in 95), as if Opus were only for the hardest work. The question also tells Jev never to rate a tier lower for being more than the work needs.

**Bigger never below smaller.** Jev still rates each tier alone, so the router also enforces the one thing that always holds: at each effort a tier is at least as likely to complete the work as every tier below it (`tier_monotonic`, on by default; `/jev-model set tier_monotonic false` uses Jev's ratings as given). Cost is still judged apart, so when Sonnet is enough, Sonnet usually still wins on price; but staying on a warm Opus can now beat rebuilding the cache on Sonnet, and Opus no longer ranks as feasible only when nothing else is. The log keeps Jev's own ratings as `jev_feasible_raw` whenever the clamp changed any. The effort descriptions describe how thorough the whole turn is (thinking, files read, tests and checks run, how far it goes before checking in), not a kind of task: low does the task as stated and tends to ask when context is missing; high reads more, runs checks and double-checks its work; max is the most thorough the model offers.

### How the pick is made

1. **Feasible pairs.** Every tier and effort pair Jev judges at least `feasibility_threshold` (0.5) likely to complete the work.
2. **Cheapest.** The router costs each pair (see [Pair cost](#pair-cost)) and finds the cheapest feasible one. A pair with a known cost sorts before one with an unknown cost; unknown costs sort by the model's list price, then the lower tier, then the lower effort.
3. **Within tolerance, the likeliest.** Feasible pairs costing within `cost_tolerance` (3%) of the cheapest may replace it, in cost order, by being at least 0.05 likelier in Jev's feasibility than the pair before. A cost difference that small is an estimate, and a clearly likelier pair is worth it; the 0.05 margin keeps hundredths in Jev's answers, or an effort whose cost is not measured yet (it looks as cheap as the rest), from pulling the pick up to a dearer level. With `cost_tolerance` 0 the cheapest always runs; with no known cost there is nothing to compare, and step 2's order stands. The log says `cheapest-feasible` or `most-feasible-within-tolerance`.
4. **None feasible.** The pair Jev judges most able runs (the cheaper of equals), logged as `model:none-feasible-most-capable`.
5. **No answer.** When Jev fails or times out, `fallback_model` is used (default `session`, the model you chose with `/model`).

So the threshold defines "able enough", and cost (then feasibility, within the tolerance) decides among the able. A switch can win (a cheaper tier that Jev judges able) or staying can win (a big warm cache that a switch would rebuild); the numbers decide, not a rule. A `/model` choice is never pinned: every turn is judged, and the `/model` choice is the session model the `session` fallback uses.

### When a step is rewritten

Only when all of these hold. Otherwise the step goes as the engine resolved it, and the reason is logged.

- `model_routing` is `on`. In `dry-run` (the default) nothing is rewritten, and the log shows what would have been sent.
- The target family's full id has been learned on this Claude Code version, it has been seen answering, and its effort support is known.
- The target has not failed earlier in this session.
- The step is the main conversation's. Subagent steps keep their own model.

**Effort.** The router sends one of the five fixed levels (`low`, `medium`, `high`, `xhigh`, `max`). It sends effort only on a step that already carries one, meaning the model takes effort. After a model switch, it sends effort only to a target seen taking effort, and none to a target that takes none. The API response does not report effort, so the log shows the effort *requested*.

**Within a turn.** The decision is bound to the turn at `turn.start`, and the first main step resolves the final model and effort. Every later step of that turn, tool loops included, reuses it, so a turn never switches back and forth. A prompt typed during a running turn joins that turn and keeps its decision.

**Failure.** If a routed request fails, the target is marked failed for the session and the rest of the turn is pinned to the session model. If the probe confirmed that a failed step can be sent again, and nothing had streamed yet, the step is resent on the session's own model.

### Measured choices (v0.7.1, 2026-11-03)

Fourteen requests, from precise to vague to hard, each sent with `claude -p "<request>" --tools "" --max-turns 1 --no-session-persistence` so only Jev's judgement is exercised (no work history, no tool calls; the conversation is a single message). Threshold 0.5, `fable_routing` off, session model Sonnet. Ratings are Jev's feasibility for the low to max efforts (`low/medium/high/xhigh/max`); the pick is the cheapest pair at or above 0.5.

| # | Kind | Request (translated) | Haiku | Sonnet | Pick |
|---|---|---|---|---|---|
| 1 | precise | Change the comment above `LoginService.SignIn` from Chinese to English, touch nothing else | .82 .87 .87 .87 .88 | .90 .93 .95 .95 .95 | **Haiku / low** |
| 2 | precise | Rename the constant `MAX_RETRY` to `MaxRetryCount` in `Config.cs`, with every use | .80 .84 .83 .82 .85 | .89 .92 .94 .95 .96 | **Haiku / low** |
| 3 | precise | Add one line to the install section of `README.md` | .93 .93 .93 .94 .95 | .96 .96 .97 .97 .98 | **Haiku / low** |
| 4 | clear, small feature | Add `SignOut` to `LoginService` with two NUnit tests and a mocked `IAuthApi` | .40 .56 .60 .52 .62 | .81 .88 .91 .91 .93 | **Haiku / medium** |
| 5 | clear, refactor | Fold three near-identical `ShowPopup` methods into one generic method, behaviour unchanged, run the EditMode tests | .22 .37 .39 .37 .43 | .58 .78 .86 .83 .86 | **Sonnet / low** |
| 6 | question | Explain which thread async/await returns to in Unity and why it hangs in a unit test | .56 .59 .58 .58 .61 | .82 .85 .87 .89 .90 | **Haiku / low** |
| 7 | vague | "Something looks off around login, take a look." | .13 .19 .21 .24 .26 | .28 .43 .49 .57 .61 | **Sonnet / xhigh** |
| 8 | vague | "The game stutters sometimes, find out why." | .13 .19 .18 .23 .24 | .37 .49 .44 .58 .57 | **Sonnet / xhigh** |
| 9 | vague | "The architecture feels messy, what do you think?" | .15 .19 .18 .20 .29 | .44 .54 .67 .67 .79 | **Sonnet / medium** |
| 10 | vague | "Make it faster." | .11 .15 .16 .20 .19 | .19 .23 .27 .34 .37 | **Sonnet / xhigh** (none feasible: most capable pair near the best rating) |
| 11 | hard bug | Double balance deduction after a SignalR reconnect on a mobile to Wi-Fi switch only; find the root cause and a fix that keeps event order | .06 .11 .13 .14 .15 | .24 .40 .54 .62 .67 | **Sonnet / high** |
| 12 | hard design | Client offline queue vs server-authoritative balance: optimistic UI, rollback, idempotent resend, UTC+8, app killed and restarted | .04 .08 .10 .12 .12 | .22 .49 .66 .72 .73 | **Sonnet / high** |
| 13 | hard migration | Rewrite the whole Addressables layer from coroutines to UniTask, about 80 files, load order unchanged, no deadlock; plan and risks first | .02 .05 .05 .06 .07 | .09 .22 .46 .43 .51 | **Sonnet / max** |
| 14 | hard, unfamiliar | IL2CPP on ARM64 reads stale data from a lock-free ring buffer; analyse the memory-ordering cause and write a correct one | .07 .13 .14 .19 .16 | .28 .45 .62 .67 .70 | **Sonnet / high** |

What the run shows:

- **Haiku** is picked for precise edits, a mechanical rename and a plain question, at low effort; a clear small feature with tests needs medium. Jev's ratings fall steadily as the work gets less certain (precise .8 to .9, a refactor .2 to .4, hard work .02 to .15).
- **Sonnet** takes everything Haiku cannot: refactors, vague requests and hard problems. The more open or the harder the request, the higher the effort it needs to clear the threshold, up to xhigh for vague ones and max for the 80-file migration.
- **Opus was never picked.** Jev rated Opus the same as Sonnet in every row (identical in nine of the fourteen, and at most 0.12 higher in the others, where it crossed 0.5 at a lower effort than Sonnet but still cost more), and Opus costs more, so the cheapest able pair was always Sonnet. Opus is reached only when Sonnet's ratings fall under the threshold and Opus's do not; in this set no request opened that gap. On the hardest request (#13, Sonnet max .51) a slightly stricter threshold would have moved it to Opus, and in the none-feasible case (#10) the router already takes the best-rated pair.
- **Fable** could not be tested. It is off by default, this account needs usage credits for it, and a headless run with tools off cannot start the probe subagent (`no tool named "Agent"`), so it was never asked about.
- **Vague requests** were not sent to Haiku in this run, unlike the vaguer prompt of an earlier test (Haiku medium .51 on a read-only look at the login code with a few tool calls of history). With history the work facts change the ratings, so repeat the check in a live session as well.
- Effort rises with uncertainty: precise requests resolve at low, vague and hard ones at high to max. Ratings across efforts are close to flat (a few hundredths), so the effort picked is often where a rating crosses 0.5, not a sharp preference.

### Measured use in real work (2026-11-03 to 2026-12-15)

Read from one person's local log (`Write log` on): 811 rounds over 17 days, versions 0.5 to 0.7.x. The log holds no prompt text, so the work is grouped by what the log records, not by what was asked.

**What the work was.** 492 rounds (61%) were not routed at all: 433 scheduled triggers, 41 task notifications and 18 peer messages. The other 319 were typed in the composer (294) or sent through the SDK (25). For 317 of them the log keeps a summary of the session's recent work, which gives the kind of work going on:

| Kind of work | Rounds | Share | Mostly picked |
|---|---|---|---|
| Editing code (files changed in the recent work) | 166 | 52% | Sonnet and Opus at low or medium |
| Git and release housekeeping (commits, pushes, tags, no file edits) | 117 | 37% | Sonnet at low or medium, Haiku at low |
| Conversation without tools (questions, discussion) | 31 | 10% | Sonnet at any effort, Haiku at low |
| Reading and investigating | 3 | 1% | Sonnet at low |

**What was picked.** Of about 1,600 routed requests (steps) with measured usage: Sonnet 71%, Opus 23%, Haiku 6%. The model changed in 120 of 1,593 (8%): 91 to Haiku, 22 from Opus to Sonnet and 7 from Sonnet to Opus; only 8 of those wrote the context again. Effort moved far more often than the model: from the `high` it came with to `medium` in 51% and to `low` in 23%, and up to `xhigh` in 4%.

**What it saved (rough).** Each request is priced twice from the tokens the API reported, at list prices (see [Prices](#prices)): once on the model it was sent on, once on the model it came with (the baseline, same tokens; a cache a switch had to write again is counted as a read there, so a switch is not made to look dearer than staying).

| | Requests | Baseline | Actual | Saved |
|---|---|---|---|---|
| Model kept (effort may change) | 1,473 | $102.37 | $102.37 | $0 |
| Opus to Haiku | 38 | $1.75 | $0.30 | $1.45 |
| Sonnet to Haiku | 53 | $1.34 | $0.57 | $0.77 |
| Opus to Sonnet | 22 | $0.94 | $0.84 | $0.10 |
| Sonnet to Opus | 7 | $0.20 | $0.41 | -$0.20 |
| **All routed requests** | 1,593 | **$106.60** | **$104.49** | **about $2.1 (2%)** |

Jev's own calls (319 requests, about 10,000 input tokens each at $0.042 per million) cost about $0.12, so the net is **about $2, or 2% of API-equivalent spend**.

Why it is small:

- The conversations were long (hundreds of thousands of tokens) with a hot cache, so 96% of the cost sat in requests that stayed on their model and read that cache. A switch there writes the whole context again, which is why the router seldom paid for one (see [Pair cost](#pair-cost)). The savings came from the few switches made while the context was small.
- Effort changes saved nothing that could be measured. The output of a request was about the same at every effort (a mean of roughly 730 to 870 tokens at low, medium and high), because most requests are short tool-call steps, so they are counted as zero rather than guessed.

Limits of this estimate: one person's work, one mix of versions; API-equivalent list prices, not a subscription bill or a promise of savings; the baseline is the model each request came with, and the answer it would have given is assumed the same; the 0.7.4 change (an unknown cache costed as a rebuild) came after most of this log.

## Costs

### Pair cost

Each tier at each effort is costed over `H` main requests (see below), in API-equivalent USD at list prices. Let `N` be the last-known context, `R` the estimated reusable tokens, `H` the horizon and `O` the expected output tokens per request at that effort:

```
context, staying  = (R × read + (N − R) × write) / 1e6   warm cache; a rebuild of N when its state is unknown (taken as cold, the conservative case)
context, rebuild  = N × write / 1e6                      a switch of model, or a cold or expired cache
pair cost         = first request's context + (H − 1) × N × read / 1e6 + H × O × output price / 1e6
```

- **Staying** means the same model as the last request, whatever the effort. An effort change is **not** costed as a cache rebuild: in the logs, two effort changes in a row (high to medium to high) left `cache_read` growing with nothing rewritten, while a model switch wrote the whole context again (a switch from Opus to Sonnet wrote 388,522 tokens). This is evidence from one session, not a documented guarantee; if effort changes are found to rebuild the cache, it will show as writes after a change.
- **Write price** follows the cache lifetime: 1.25× input for 5 minutes, 2× for an hour.
- **Output** (thinking included) is the median of the output tokens of recent main requests (the latest 40 per effort, numbers only, kept across sessions in `$.store` under `outputs`). The median is used because a few very long answers would drag a mean. An effort uses its own median once it has 10 samples; until then every effort shares the median over all efforts, so effort does not change the cost (no ratio between efforts is assumed), and with fewer than 3 samples in all, output is left out of every pair alike. In the logs most requests are short tool-call steps, so the output cost is small beside the context cost.
- **Horizon `H`**: `cost_horizon`, or with 0 (default) the median number of main requests per turn over the last turns (kept across sessions under `turnlen`; 5 until three turns have been seen). The decision binds to the whole turn, so the turn's requests are what a switch pays back over.
- **Current model**: the model that answered last; before any response was seen (a new session or a plugin reload), the session model mapped to its learned id.

Unknowns stay unknown: a pair whose model has no price, or a conversation whose size is unknown, has no cost and sorts after the costed ones.

### Cache lifetime

`cache_ttl=auto` (default) takes the lifetime from TTL-specific cache-write counters when a response shows them. Claude Code 2.1.296 does not, so `auto` assumes **1 hour on a subscription** (Claude Code caches for an hour there, dropping to 5 minutes once usage runs into overage) and 5 minutes otherwise. A subscription is recognised by the rate-limit windows `$.session.usage()` reports. `5m` and `1h` are explicit assumptions. None of these changes any request.

### Observations and uncertainty

Every main response records only `usage.model`, `input_tokens`, `output_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens`. Missing counters remain unknown. `input_tokens` is uncached input; total observed context is `input + read + write`, never `input` alone. Hit ratio is `read / total`.

`$.session.usage()` adds its last-response `context.tokens`. This is a last-known context, not an exact count for the upcoming prompt. Each request's start time is captured immediately before sending; the lifetime includes time spent streaming the answer.

Cache status (`cold`, `warm`, `hot`, `expired`, `unknown`) and reusable tokens are **estimates**, distinct from observed counters. A cache is labelled hot when the context reaches `cache_min_tokens` (20000) and the hit ratio reaches `cache_min_hit_ratio` (0.8); hot and warm are costed alike. Estimated reusable input is capped at `min(last-known context, last read + last write)`. After switching away, the router assumes **zero target cache reuse**, including a switch back to an earlier model. A conversation already under way when the router first sees it, as after a plugin reload, is `unknown`, not `cold`: its cache may well be warm. Costs take `unknown` as a rebuild, the conservative case: logs showed such caches mostly gone, and assuming a warm read made staying look cheaper than it was.

Conversation cache facts, actual-answer tracking and final plans stay in session memory. They are discarded on `/clear`, `/resume`, a changed session ID or a plugin reload. Compaction and a drop in last-known context invalidate cache evidence. Subagent usage can teach capabilities but never updates main cache facts.

### Prices

Where a model's price comes from, in this order, with the source shown by `/jev-model facts`:

1. **Set by you**: `/jev-model facts price <model id> <input> <output> [cache read]` (USD per million tokens). A refresh never overwrites it.
2. **A refresh**: prices stored by [the refresh](#model-facts-and-refreshing-them), each with the page it came from and the date.
3. **The built-in snapshot** in `cache.ts`, checked on **2026-10-14** against [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing), including Haiku 5.5's over-100k-token rates and the 0.05× cache-read rate of Opus 5.5 and Sonnet 5.5.
4. **An estimate**: a model with none of the above is costed like the latest known model of its own family (a new Sonnet like the newest priced Sonnet), never from another family. The estimate is never silent: the round log marks the candidates `price: estimated-from <model>`, a toast and a notice in the conversation say it once per model, and the status page and the refresh reminder name it. A family with no known price at all (Fable) gets no estimate, so its cost stays unknown.

Prices only describe observed full ids; routing targets still come only from Claude Code's available models and learned ids. Special variants (`[1m]`, fast, plan) get no price, and long-context rates a model does not have are not guessed. Below a model's minimum cacheable length, input is costed at the uncached rate; the per-model minimums in `cache.ts` have **not** been checked against the current Prompt caching page.

This is a relative **API-equivalent resource proxy**, not measured subscription quota, a Claude bill, or a promise of savings. The router never adds an Anthropic key, changes credentials, rewrites requests beyond `model` and `effort`, or calls paid Anthropic APIs.

The step log also keeps the older switching estimate for a model change (`cache_advice`: premium and break-even against the last observed request) for reference; it does not affect the pick.

## Model facts and refreshing them

Four kinds of facts can change without a release. They are kept in `$.store` (key `facts`) and each item records where it came from (a URL on an Anthropic domain), the date and who set it (a refresh, or you):

| Item | What it is |
|---|---|
| `price:<model id>` | Input, output, cache read and cache write prices per million tokens, and a second rate above 100k tokens where a model has one |
| `tier:<family>` | What Jev is told a tier can do (replaces the built-in text) |
| `effort:<level>` | What Jev is told an effort gives. Effort lists and levels read from the web are marked "documented, unverified": the router still learns which model really takes an effort from the engine |
| `template:feasible` | The wording of the question about each tier and effort, with the placeholders `{family}`, `{effort}`, `{description}` and `{effortDescription}` and no others |

**Precedence.** What you set (`/jev-model set model_haiku …`, `/jev-model facts price …`) beats a refresh, a refresh beats the built-in text and prices. A refresh cannot overwrite what you set; the result names what it left alone.

**Refreshing.** Routing is automatic; refreshing is something you start. Run `/jev-router:refresh-models` (a skill; `/jev-model refresh` prints this line). Claude calls `get_model_facts` to see what is missing, reads **only Anthropic's own pages** (`anthropic.com`, `claude.com`, `claude.ai`, `platform.claude.com`, `docs.claude.com`, `code.claude.com`) with WebFetch, and stores what they say with `set_model_facts`, then shows you the diff. The plugin itself never fetches anything from the web.

`set_model_facts` checks everything before it stores anything, and one error stores nothing:

- the source is an https URL on an Anthropic domain (a subdomain is fine; a look-alike is not);
- model ids are known families (`claude-haiku|sonnet|opus|fable-…`), prices are not judged against ranges or ratios (the official page is the authority, and a model's cache hit can be 2.5%, 5% or 10% of input); only their shape is checked (positive numbers), a cache write the page states is kept and an absent one is derived (1.25× and 2× of input);
- tier descriptions say what the tier **can** do and are refused if they say what it is "reserved for" or "only for" (such wording once made Jev rate Opus below Sonnet in nearly every round), at most 500 characters each; the template at most 2000 and with only the four placeholders, both descriptions required.

Tier and effort descriptions and the template are proposals: the skill shows them to you before you rely on them, and `/jev-model facts rollback` undoes the last change (the previous version is always kept; a second rollback redoes it).

**A reminder, not a nag.** The plugin cannot see Anthropic's site, so it detects locally that a refresh is worth running: a model Claude Code lists or that was seen answering has no price, a listed family has no price at all, or the stored facts (or the built-in snapshot) are older than `facts_stale_days` (30). Once per session it shows a toast and the status page gets a line naming what is missing (for example `claude-xxx has no price`) and `/jev-router:refresh-models`; one log line of names and numbers is written. It never touches the network and never blocks routing. Turn it off with `refresh_reminder` (settings page); running a refresh that prices the model clears it.

**Not verified by the tests.** Whether Claude, running the skill, can call the plugin's tools in every host. The tools register like `decide` does, and the tests drive them as a tool call and check what they store; only running the skill for real shows that.

## Facts Jev judges with

### Recent context

With `jev_context_enabled` on (default), Jev gets up to `jev_context_chars` (12000) characters from the last `jev_context_messages` (16) user and assistant messages. The same excerpts serve every feasibility question in the request. Tool calls and results, subagent text, slash commands, router notes, code blocks and skill bodies are left out. The TypeSafe key, `Bearer` tokens, private keys and `password=`/`api_key=`-style values are redacted before sending. Excerpts go to `api.typesafe.ai` with the prompt; they are never logged.

**How the budget is spent.** The budget is used in full: a short message keeps all of its text and the long ones share the rest, shortest first. A message that has to be cut keeps its start and its end (an answer's conclusion is usually in its last lines), marked with ` … `. The prompt and the excerpts share one state budget of 24000 characters (`STATE_CHAR_BUDGET`): Jev 1.13 takes 32k tokens for the state plus its longest question, a character can be a whole token (CJK, code), and the questions take a share. The prompt is held to `max_prompt_chars` (4000) and the excerpts to what it leaves, 3000 characters being kept back for the routing facts. Only one model is offered (`jev-1.13.0`; `jev-latest` and `jev-preview` point to it), at $0.042 per million input tokens, so a full request costs a fraction of a cent. More conversation also means more of it leaves your machine for `api.typesafe.ai`: lower `jev_context_chars` to share less, or turn `jev_context_enabled` off.

### Context size

`routing_context.context` tells Jev how large the conversation is and what each tier is known to hold, so its feasibility judgments can weigh whether a tier can take the conversation at all. The router enforces nothing from it.

- `conversation_tokens`: the last-known context from `$.session.usage()`.
- `per_tier.<tier>.largest_context_answered`: the biggest context (input + cache read + cache write) a response on that tier's learned id came back over, main or subagent. It only grows, and is kept with the learned ids per Claude Code version.
- `per_tier.<tier>.context_window_reported`: the window Claude Code reports for the session model; other tiers are `null`, since a mod cannot ask for another model's window.
- `per_tier.<tier>.failed_this_session`: whether a routed request to that tier failed in this session.

`null` means no evidence either way, not "unlimited". No window is written into the code.

### The work in progress (experimental)

Two switches, both on by default, add what the conversation has been doing to the questions about model and effort, so Jev can judge how big or how risky the work is and what the code at hand is like. Both read only the conversation's own tool records (`$.session.messages()`), never the project, and only while model routing is on and `Share recent context with Jev` (`jev_context_enabled`) is on: turning that off sends the prompt alone. The first time the code goes out the router says so once, with how to stop it.

- **`work_summary`**: counts of the recent tool calls (the latest 40) and the failed ones, the files edited (with how often) and read, and from git the branch, the number of changed and untracked files and the lines added and removed (`git status` and `git diff --numstat HEAD`, two reads that give up after two seconds). Paths and numbers only: no code, no command text, no output. A path that looks like a secret (`.env`, a keystore, a key, a name with `password`, `secret`, `token`) is replaced.
- **`code_snippets`** ("Share the gist of the code with Jev"): the gist of the code those records hold, in two parts. **`code_outline`**: for up to five files lately read or edited, newest first, what the file is for (its opening comment) and the signatures of its types and methods (C#, TypeScript, JavaScript and Python are recognised; no bodies), within 2,500 characters. **`code_snippets`**: short code, within 4,000 characters: the text just edited (before and after, up to 12 lines each), the last 8 lines of a failed command's output (not the command), and the start of the last two files read. Keys and tokens are redacted and a file whose path looks like a secret is left out. **This sends source code to api.typesafe.ai**; turn it off if your organization does not allow that.

The request carries them as `routing_context.work`, with a note that they may belong to an earlier task, and the questions about each tier and effort say what the fields are. The log keeps counts only (tool calls, files, whether git answered, outlines, snippets), never a path or any code.

### Previous attempt

`routing_context.previous_attempt` counts the last turn's routed-request failures, failed tool calls and denied tool calls. These are execution counts, not a judgment that an answer was wrong (`correctness: unknown`).

## How the router learns model ids

`turn.step` refuses a bare alias such as `opus`. A probe on Claude Code 2.1.296 showed this, so the router sends only full ids that the engine itself resolved. It never uses a list of its own. It learns them, per Claude Code version, into `$.store` under `caps`, from three sources:

- **Every response**, main or subagent. `usage.model` is the actual answering ID. Matching the sent ID confirms capabilities; if the engine answers on a different ID its requested effort is unknown and no effort support is invented. `e.model` alone is never used as the previous actual model.
- **A `/model` switch**, through `classic.PostModelSwitch` `to_model`.
- **`/jev-model probe`**, which starts tiny background subagents per routable family with `$.agent.spawn({ model: alias })`. Each subagent's first step teaches that family's id and effort support. If no resend check has been done on this version, the probe also arms one on your next message: that message is first sent to a model id no account has, then resent on the session model.

**Automatic probe.** With `auto_probe` on (default), the router probes without being asked: when a turn starts and a listed family's id or effort support is not known on this Claude Code (first use, or after an update), and when a routed request to a family fails (its id may have changed). Each family is probed at most once per load, with one tiny background subagent; a toast says so. The resend check is never armed automatically, since it sends a request meant to fail. A probe subagent's reply ("OK") would enter the conversation as another session's message and start a turn of its own, so it is dropped with one line, `jev-router: model probe finished`. Model routing `off` probes nothing.

**Probing comes first.** A message that needs a probe does not go on until the probe ends. The order is: probe, then Jev chooses the model, then the conversation goes on. When a family is unknown at the first message, the router starts its probe subagent and waits (the status line says `jev: probing sonnet before choosing a model`) until the family's id and effort support are learned, at most `probe_wait_ms` (20000 ms; 0 does not wait and probes at the turn as before). Then Jev is asked and the model chosen. If a routed request fails, it goes back to the probe: the family is probed again and waited for, then the same pair is asked again with the id just learned, up to two probes; after that the fallback model carries on. A failed request is asked again only where the resend check has passed and nothing was streamed yet; otherwise the family is probed and the fallback is used straight away. Probing relies on the probe subagent's steps reaching the router while the message waits; if they never do (an engine that holds the message until the hook returns), the wait runs out once and the message goes on.

**Effort levels.** The five levels Claude Code names (`low`, `medium`, `high`, `xhigh`, `max`) are fixed in `model.ts`, and Jev judges every routable tier at every one. Claude Code silently lowers a level a model does not take, and a mod cannot learn which a model takes: a probe on Claude Code 2.1.296 showed that a subagent's step carries the level asked whatever the model, and that no classic event reports the level applied for a subagent `$.agent.spawn` started. So a pair Jev judges at `xhigh` or `max` may actually run one level lower, and it is costed at the level asked. Because the cheapest able pair runs, a higher level is chosen only when no cheaper pair is judged able, or when it is clearly likelier (by 0.05 or more) among pairs of nearly the same cost.

## Settings

The settings page holds the settings people change:

| Setting | Default |
|---|---|
| TypeSafe API key | (none; secure storage) |
| Router enabled | on |
| Write log | off |
| Reset all settings to defaults | off |
| Automatic decisions (`decision_routing`) | on |
| Model routing | dry-run |
| Share a summary of the work with Jev (`work_summary`, experimental) | on |
| Share the gist of the code with Jev (`code_snippets`, experimental) | on |
| Route to Fable (`fable_routing`) | off |
| Fallback model | session |
| Feasibility threshold | 0.5 |
| Share recent context with Jev (`jev_context_enabled`) | on |
| Show choices in the conversation (`chat_notice`) | on |
| Remind me to refresh model facts (`refresh_reminder`) | on |

The rest are kept off the page, saved in `$.store`, and changed with `/jev-model set <name> <value>`. They apply at once:

| Name | Default | Range |
|---|---|---|
| `model_haiku` / `model_sonnet` / `model_opus` / `model_fable` | see `/jev-model settings` | up to 500 characters |
| `tier_monotonic` | true | true / false |
| `effort_low` / `effort_medium` / `effort_high` / `effort_xhigh` / `effort_max` | see `/jev-model settings` | up to 500 characters |
| `cache_min_tokens` | 20000 | 0 to 10000000 |
| `cache_min_hit_ratio` | 0.8 | 0 to 1 |
| `cache_ttl` | auto | auto / 5m / 1h |
| `cost_horizon` | 0 (learned from recent turns) | 0 to 100 requests |
| `cost_tolerance` | 0.03 | 0 to 0.5 (share of the cheapest feasible cost) |
| `auto_probe` | true | true / false |
| `probe_wait_ms` | 20000 | 0 to 120000 ms the first message waits for a probe |
| `facts_stale_days` | 30 | 1 to 365 days before the refresh reminder says the facts are old |
| `decision_confidence_threshold` | 0.6 | 0.5 to 1 |
| `jev_context_chars` | 12000 | 0 to 20000 |
| `jev_context_messages` | 16 | 1 to 40 |
| `jev_model` | jev-latest | 1 to 64 characters |
| `timeout_ms` | 9000 | 1000 to 9000 |
| `max_prompt_chars` | 4000 | 200 to 20000 |

Settings of removed features (skill selection, saved tools, escalation: `skill_routing`, `gate_threshold`, `fits_threshold`, `skill_trim_hint`, `tool_*`, `escalation`, `escalate_*`, `shortlist_size`) are ignored if they are still stored; the status page lists them once, and they can be deleted from the settings file. Each setting has one home and is read from it alone. A tier or effort description or the question template you did not set yourself comes from the last refresh, if there is one, else from the built-in text. `/jev-model unset <name>` restores one default; `/jev-model defaults` (or the reset switch) restores both homes and keeps the API key. All defaults are starting points, not measured optimums.

## Commands

| Command | What it does |
|---|---|
| `/jev-model` | Status: mode, threshold, routable models, probe results, cost basis, model facts and any refresh suggestion, ignored old settings, last step |
| `/jev-model on` / `dry-run` / `off` | Saves `model_routing`. `off` restores Claude Code's own behaviour, because the router never changes `/model` or settings |
| `/jev-model cache` | Shows the cache and cost settings |
| `/jev-model fallback <session\|haiku\|sonnet\|opus>` | Saves the fallback model used when Jev gives no answer |
| `/jev-model settings` | Lists every setting with its value, default and home |
| `/jev-model set <name> <value>` / `unset <name>` | Changes or restores one setting in its own home |
| `/jev-model defaults` | Restores every setting except the API key |
| `/jev-model probe` | Learns each family's full id and effort support through tiny subagents |
| `/jev-model reset` | Clears learned ids and this session's failed models |
| `/jev-model models` | Shows the models this Claude Code lists and which are routable |
| `/jev-model facts` | Lists the stored facts with source, date and who set each |
| `/jev-model facts rollback` / `clear` | Goes back to the version before the last change (again to redo it) / removes every stored fact (the built-in snapshot stands) |
| `/jev-model facts price <model id> <input> <output> [read]` | Sets a price yourself (USD per million tokens); a refresh leaves it alone |
| `/jev-model refresh` | Says to run the skill `/jev-router:refresh-models`; it fetches nothing itself |
| `/jev-log` | Shows the last 20 log lines; `/jev-log clear [today|all]` empties today's or every dated log file |
| `/jev-data` | Shows local Jev data; clear logs, learned routing data, or both (model facts are cleared with `/jev-model facts clear`) |

## Logs

Logging is **off by default**. Turn on `Write log` in the plugin settings to record it. While it is off, nothing is written and `/jev-log` says so; routing works the same.

Logs go to `~/.claude/plugins/data/jev-router-jev-local/logs/YYYY-MM-DD.jsonl` (UTC dates). Each line has one of these types:

- `round`: `jev_feasible` per tier and effort, `candidates` (every pair with its feasibility and cost parts, cheapest first), `cost_basis` (context size, cache status, cache lifetime source, horizon and where it came from, tolerance, output sample count and median per effort), the `decision` (pair, `how`, cost, threshold; a candidate whose price is an estimate carries `price: estimated-from <model>`), recent-context metadata (source, message count, length; never the text), and each Jev call's status, latency and token counts.
- `step`: the model and effort a request came with, Jev's recommended pair, the final recommendation, what was sent, the model the API reported answering, reasons and fallback. `observed_usage` holds actual counters or null; `cache_advice` holds the estimated cache state and, when calculable, the older switching estimate for a model change.
- `probe`, `session`, `reset`.
- `facts`: a refresh or your change stored items (names only); `reminder`: a refresh was suggested, with the reasons (`no-price:<model>`, `no-price-family:<family>`, `stale:<days>d`).
- `decision`: typed-decision outcome, question count, uncertain count, threshold and duration only.

The log never holds the API key, request headers, prompt text or excerpt text.

`/jev-log clear` empties the current UTC day's log; `/jev-log clear all` empties all dated Jev log files. `/jev-data` shows the local data categories and supports:

- `/jev-data clear logs [today|all]` (defaults to all dated logs).
- `/jev-data clear learned` removes learned model capabilities, output samples and turn lengths (and the saved-tool lists older versions left in the store), and resets this session's temporary routing facts.
- `/jev-data clear all` clears logs and learned data together; settings, the API key and model facts stay.

These clear commands preserve plugin settings and the API key. Log files are emptied and left as zero-byte dated files; if logging is enabled, new lines are written again on later events.

The line under each answer names who answered: the actual answering model, the requested effort, and the pick (`cheapest feasible opus/high ~$0.865/5 requests`) or the fallback. The panel's model display can stay on the session model even when a request was routed; the line under the answer is the record.

## Subscription

The router never touches Claude's credentials. Jev requests go to `api.typesafe.ai` without them. Each turn records whether `$.session.usage()` reported rate-limit windows, which Claude Code reports only on a subscription; on one, costs assume the hour-long cache (see [Cache lifetime](#cache-lifetime)).

## Branches and releases

- **`main`** holds releases only. It is always the latest release, and installs are pinned to it (`--marketplace DarkisuSu/Jev-Claude-Router#main`).
- **`development`** holds every change. Work and test there; a release is a merge of `development` into `main`.
- The version is the `version` in `plugin.json`. It is raised on `development` as part of a release, and `main` then carries it. Each release is tagged `v<version>` (for example `v0.3.1`) on the `main` commit that carries it. A tag marks a release only; installs follow `main`, not a tag.
- This section is kept identical on every branch. A change to these rules is made on `development` and merged into `main` in the same step.

## Develop

```
claude plugin validate plugins/jev-router
claude plugin test plugins/jev-router
```

Tests answer Jev with the test's own `http.fetch` hook and model requests with the test's own `turn.step` hook. They use a placeholder key and make no network or model calls. They verify routing behaviour, not Jev's accuracy or real task success.

### Measuring the judgment against the real Jev

The unit tests cannot say whether Jev's feasibility answers are any good. After a change to the question wording, a tier or effort description or what is sent to Jev, check it end to end: for each labelled request run `claude -p "<request>" --tools "" --max-turns 1 --no-session-persistence` from the project folder (`--tools ""` switches every tool off), then read the new `round` lines with `"origin":"sdk"` from the log (`write_log` on): `jev_feasible` and the `decision`. Use a precisely described mechanical edit (the smallest tier at low effort must rate feasible), a cross-layer design question (it must not), and a few in between, and report the pairs picked against what you would have chosen.

### Interface limits

Validated and mock-tested with Claude Code 2.1.296 (the binary bundled in the official VS Code extension). Not available to a mod: the exact upcoming input count, the live cached-prefix identity, the remaining TTL, the extent of a partial invalidation, the effort actually applied, the target model's token count for the same text, subscription-quota cost, and a cache-safe per-message effort control. Unknown data is reported as unknown, never estimated as a measurement.

### Verify in the official VS Code extension

1. Stay on `development`, run `/reload-plugins`, then `/jev-model models` and `/jev-model settings`.
2. Keep `dry-run` and turn on `Write log`. On first use the next message probes each unknown family by itself (one tiny subagent each, a toast, and `jev-router: model probe finished` in place of each reply); `/jev-model probe` does the same on demand and also arms the resend check. Confirm the learned ids in `/jev-model`, then `/jev-model on`.
3. Build a long context and send follow-ups. In `/jev-log`, check the round's `cost_basis` (TTL `subscription-1h` on a subscription), `candidates` and `decision`, and the steps' `observed_usage` read/write counts.
4. Send a request a small model clearly cannot do well and check that its pairs fall below the threshold in `jev_feasible`, so a dearer able pair runs.
5. Wait past the cache lifetime and confirm the next turn sees `expired` and staying is costed as a rebuild for a model switch only; a running tool loop keeps its plan. Confirm `/clear`, `/resume`, compaction and a separate chat start without earlier cache facts.
6. Change a description with `/jev-model set`, reload, and confirm `/jev-model settings` and the next request use it. Restore with `unset` or `defaults`.
7. Run `/jev-router:refresh-models`, check that Claude reads only Anthropic pages and shows a diff, then `/jev-model facts`, `/jev-model facts rollback` and `/jev-model` (no refresh suggestion afterwards).
