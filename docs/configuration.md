# Configuration

Prow github actions reads one YAML document, `prow.yaml`, from up to two places and
layers them: an organization-wide file, then the repository's own file. A repository
with only the legacy `.prowlabels.yaml` needs no changes.

## Where configuration lives

Tiers, lowest precedence first. Later tiers override earlier ones.

Tier | Location | Notes
--- | --- | ---
Built-in | `/lifecycle`, `/stage`, `/status` defaults | see [labeling](./labeling.md#lifecycle-stage-and-status-labels)
Organization | `<owner>/.project` repo, `prow.yaml`; then `<owner>/.github` repo, `prow.yaml` | first found wins; a missing repo or file is skipped
Explicit source | the `config` input | **replaces** the organization tier when set; must exist
Repository | the event repository, default branch: `.github/prow.yaml`, `.github/prowlabels.yaml`, `prow.yaml`, `.prowlabels.yaml`, then the `.yml` spelling of each, in that order | first found wins

A 404 on an organization or repository probe is silent. Any other error (permissions,
rate limit, 5xx) fails the run. Every probe of a tier is sent at once, but the outcome is
the one probing in order would give: an error on a probe ranked after the file that wins is
ignored, and an error ranked before it fails the run. Label commands require a file in at least one tier;
otherwise the run fails with
`no prow configuration found: looked for prow.yaml in <owner>/.project and <owner>/.github, and .github/prow.yaml, .github/prowlabels.yaml, prow.yaml, .prowlabels.yaml (.yaml/.yml) in <owner>/<repo>`.

The configuration is read once per run, however many commands the comment carries.

### The `config` input

```yaml
- uses: cncf/prow-github-actions@v3.5.0
  with:
    config: cncf/prow-config:configs/prow.yaml@v1
    github-token: ${{ secrets.GITHUB_TOKEN }}
```

Form | Read with | Notes
--- | --- | ---
`owner/repo:path[@ref]` | `github-token` | `ref` is a branch, tag or SHA; defaults to the default branch
`https://…` | anonymous `fetch`, 5 s timeout | must answer 2xx; `http://` is refused

When `config` is set the `<owner>/.project` and `<owner>/.github` repositories are not
consulted. The repository tier still applies on top. A 404 or non-2xx answer fails the run:
an explicit source must exist.

A private cross-repository source is readable only when `github-token` can read it. The
default `GITHUB_TOKEN` is scoped to the event repository, so use a token (or GitHub App
installation token) with read access to the configuration repository. There is no
separate token input.

## `prow.yaml`

```yaml
labels:
  # plain list: labels stack
  area:
    - api
    - docs

  # values may carry the GitHub label color (6 hex digits) and description
  kind:
    - name: bug
      color: d73a4a
      description: Something is not working
    - name: cleanup
      color: c5def5
    - feature

  # mapping: a later /priority replaces any existing priority/* label
  priority:
    values: [low, high]
    exclusive: true

  # the /label allowlist, applied verbatim without a prefix
  labels:
    - documentation
    - question

# needs-* labels: see the require_matching_label section below
require_matching_label:
  - regexp: ^kind/
    missing_label: needs-kind
    issues: true
    prs: true
    missing_comment: Please add a kind label with /kind.
  - regexp: ^area/
    missing_label: needs-area
    prs: true
    grace_period_duration: 5s

# the merge gate; these are the defaults (labels is [lgtm, approved] once the pull request's base branch has OWNERS files)
tide:
  labels: [lgtm]
  missing_labels: [do-not-merge/*, needs-rebase, hold]
  merge_method: merge
  merge_on_events: true
  merge_queue: auto

# the label /hold applies; this is the default
hold:
  label: do-not-merge/hold

# reviewers requested from OWNERS files when a pull request opens
blunderbuss:
  request_count: 2
  max_request_count: 4
  exclude_approvers: false
  ignore_drafts: true
  ignore_authors: ['dependabot[bot]']

# /approve on repositories with OWNERS files; these are the defaults
approve:
  require_self_approval: false
  ignore_review_state: false
  lgtm_acts_as_approve: false
  github_review: false

# /lgtm records the reviewed commit as a prow/lgtm commit status; this is the default
lgtm:
  bind_to_commit: true

# the sweep job evaluates the pull requests updated within this window; this is the default
sweep:
  lookback: 1h

# who may run the label, /hold, /close and review commands; these are the defaults
authorization:
  labels: anyone
  hold: anyone
  close: collaborators
  review: members
  users: []

# the CLA check is off until signatures is set; these are the other defaults
cla:
  label_prefix: cla
  ignore: []
  domains: []
  allow_bots: true
  # exempt_label is unset: no label waives the check
```

### `labels`

A mapping of label sections. Every key becomes a `/<key>` command once listed in
`prow-commands`; see [labeling](./labeling.md#any-key-is-a-command) for command semantics.

Section form | Meaning
--- | ---
`key: [a, b]` | allowed values; labels stack
`key: { values: [a, b], exclusive: bool }` | `exclusive: true` takes one value and replaces existing `key/*` labels

Value form | Meaning
--- | ---
`bug` | the label `key/bug`
`{ name: bug, color: d73a4a, description: … }` | the same label with metadata; `color` is six hex digits, no `#`

`color` and `description` are applied by the [`label-sync` job](./cron-jobs.md#label-sync);
label commands themselves only use `name`. Quote a color made only of digits
(`color: '123456'`) so YAML keeps it a string.

The `/label` allowlist is the section named `labels` inside `labels`:

```yaml
labels:
  labels:
    - documentation
```

### The label catalogue

The [`label-sync` job](./cron-jobs.md#label-sync) creates and updates the union of:

Source | Labels | Color, description
--- | --- | ---
every `labels.<key>` section | `<key>/<value>`; the `/label` allowlist `labels.labels` verbatim | from the value's `color` and `description`
built-in `/lifecycle`, `/stage`, `/status` values | `lifecycle/frozen`, `lifecycle/stale`, `lifecycle/rotten`, `stage/alpha`, `stage/beta`, `stage/stable`, `status/approved-for-milestone`, `status/in-progress`, `status/in-review` | only when the configuration has no section of that key
the action's own commands | `lgtm`, `approved`, `hold.label` (`do-not-merge/hold`) and the legacy `hold`, `help wanted`, `good first issue` | built-in
`require_matching_label` | every `missing_label` | `ededed` for `needs-*`

Precedence per label: the configuration's `color`/`description`, then the built-in
default, otherwise none (GitHub picks a color; no description is written). Built-in
colors follow [kubernetes/test-infra `label_sync`](https://github.com/kubernetes/test-infra/blob/master/label_sync/labels.yaml)
where the label exists there:

Label | Color
--- | ---
`lgtm` | `15dd18`
`approved` | `0ffa16`
`hold`, `do-not-merge/hold` | `e11d21`
`help wanted` | `006b75`
`good first issue` | `7057ff`
`lifecycle/frozen` | `d3e2f0`
`lifecycle/stale` | `795548`
`lifecycle/rotten` | `604460`
`needs-*` | `ededed`

Labels declared under `labels:` in [OWNERS files](./commands.md#owners) are **not** part of
the catalogue: the job has no pull request to scope a tree walk to. List them in a
`labels` section (or the `/label` allowlist) as well, or create them by hand;
[`owners-label`](./labeling.md#labels-from-owners-files) skips a label the repository lacks.

Names are unique case-insensitively (the first definition wins) and the job never
deletes or renames a label. Label commands refuse labels the repository does not have
([labeling](./labeling.md#labels-must-exist-in-the-repository)), so run the job after
changing the configuration:

```yaml
name: Sync labels from prow.yaml
on:
  workflow_dispatch:
  push:
    branches: [main]
    paths: [.github/prow.yaml]

permissions:
  contents: read
  issues: write

jobs:
  execute:
    runs-on: ubuntu-latest
    steps:
      - uses: cncf/prow-github-actions@v3.5.0
        with:
          jobs: label-sync
          github-token: '${{ secrets.GITHUB_TOKEN }}'
```

### `require_matching_label`

A list of rules modelled on Prow's [`require-matching-label`](https://github.com/kubernetes-sigs/prow/tree/main/pkg/plugins/require-matching-label)
plugin: an issue or pull request with no label matching `regexp` gets `missing_label`;
once a matching label arrives `missing_label` is removed again. Each `missing_label` is
part of the [label catalogue](#the-label-catalogue), so the
[`label-sync` job](./cron-jobs.md#label-sync) creates it; a `missing_label` the repository
does not have fails the run like any other label
([labeling](./labeling.md#labels-must-exist-in-the-repository)).

Field | Required | Meaning
--- | --- | ---
`regexp` | yes | a JavaScript regular expression matched, case-sensitively, against every label on the object
`missing_label` | yes | the label added when nothing matches; compared case-insensitively
`issues`, `prs` | no | which objects the rule applies to; when neither is set both are `true`, when one is set the other is `false`
`missing_comment` | no | comment posted together with `missing_label`; deleted again when the label is removed
`grace_period_duration` | no | how long `opened`/`reopened` wait before evaluating, ex: `5s`, `2m`, `500ms`; default `0`, capped at `30s`

Event | Evaluates
--- | ---
`issues` / `pull_request` `opened`, `reopened` | every applicable rule, after the longest `grace_period_duration` among them (so other labelers act first); labels are re-read after the wait
`issues` / `pull_request` `labeled`, `unlabeled` | the rules whose `regexp` matches the changed label, **or whose `missing_label` is the changed label**
`issue_comment` [`/check-required-labels`](./commands.md) | every applicable rule, no grace period

Labels on the object | Action
--- | ---
no `regexp` match, no `missing_label` | add `missing_label`; post `missing_comment` if set and not already posted
a `regexp` match and `missing_label` | remove `missing_label`; delete the bot's earlier `missing_comment`
otherwise | nothing

The comment ends with an invisible marker,
`<!-- prow-github-actions/require-matching-label: <missing_label> -->`, which is how a later
run finds the bot's own comment to delete it and avoids posting it twice. Only comments by a
bot account (`github-actions[bot]` or any `Bot` user) are deleted.

A `grace_period_duration` in Go's syntax (`1m30s`) is accepted; anything else fails the run.
Longer than `30s` is clamped because the wait burns Actions minutes.

Divergences from Prow:

- a `labeled`/`unlabeled` event on the `missing_label` itself re-evaluates the rule, so a
  `needs-kind` removed by hand while no `kind/*` label exists is re-added. Prow only reacts to
  labels matching `regexp`. This matches the cncf/automation labeler that repositories are
  migrating from;
- the grace period is capped at `30s`.

The workflow must subscribe to the events; see [events](./events.md#issues-and-pull_request).

### `tide`

The [merge gate](./automatic-merging.md#the-merge-gate) of the event handlers and the `lgtm`
job, modelled on Prow's tide query. Every field is optional; a configured list **replaces** the
default list rather than extending it.

Field | Default | Meaning
--- | --- | ---
`labels` | `[lgtm]`; `[lgtm, approved]` when the PR's base branch has [OWNERS files](./commands.md#owners) | every pattern must match a label on the PR
`missing_labels` | `[do-not-merge/*, needs-rebase, hold]` | no pattern may match a label on the PR
`merge_method` | the `merge-method` input, else `merge` | `merge`, `squash` or `rebase`; wins over the input
`merge_on_events` | `true` | `false`: the `pull_request`, `pull_request_review` and `check_suite` handlers merge nothing; only the cron does ([event-driven merging](./automatic-merging.md#event-driven-merging))
`merge_queue` | `auto` | `auto`: when the base branch requires a GitHub merge queue, a PR that passes the gate is enqueued (one GraphQL query, then `enqueuePullRequest`) instead of merged, and the bot's entry is dequeued when the gate breaks; `off`: never call GraphQL, always `PUT /merge` (a 405 on a queue branch) ([merge queues](./automatic-merging.md#merge-queues))

Entries are label names compared case-insensitively; `*` matches any run of characters,
`/` included. An empty name, an unknown `merge_method`, a non-boolean `merge_on_events` or a
`merge_queue` other than `auto`/`off` fails the run.

The `labels` default is decided per pull request from its base branch: when `tide.labels` is not
configured, one recursive listing of that branch's tree (`GET /git/trees/{base}`, memoized per
branch for the run) tells whether any `OWNERS` file exists; if so
[`approved`](./commands.md#approve) joins `lgtm`. The [OWNERS](./commands.md#owners) that
`/approve` consults come from the same branch. An explicit `labels` list always wins and skips
the listing.

### `hold`

Field | Default | Meaning
--- | --- | ---
`label` | `do-not-merge/hold` | the label [`/hold`](./commands.md) applies; cancel removes it and the legacy `hold`

The label is in the [label catalogue](#the-label-catalogue) and, like every command label,
must exist in the repository. It is refused by `/label` and `/remove-label`. Set
`label: hold` to keep the pre-`do-not-merge/hold` name; see
[upgrading](./automatic-merging.md#upgrading-from-the-hold-label).

### `blunderbuss`

Modelled on Prow's [`blunderbuss`](https://github.com/kubernetes-sigs/prow/tree/main/pkg/plugins/blunderbuss)
plugin: when a pull request opens, request reviews from the people the
[OWNERS files](./commands.md#owners) of the base branch name for its changed files. The
section is optional; with no OWNERS files in the repository the plugin is a no-op.

Field | Default | Meaning
--- | --- | ---
`request_count` | `2` | reviewers to request; integer ≥ 1
`max_request_count` | unset | never leave the pull request with more requested reviewers than this in total, a requested team counting as one; ≥ `request_count`
`exclude_approvers` | `false` | only `reviewers` are candidates, not `approvers`
`ignore_drafts` | `true` | a draft waits for `ready_for_review`; `false` requests on `opened` and skips `ready_for_review`
`ignore_authors` | `[]` | pull requests by these authors get no automatic request (case-insensitive)
`delay` | `0` | wait this long after `opened` (or `ready_for_review`), then request only if the pull request still has no requested reviewer or team and no review; a Go style duration (`30m`, `1h`), at most `24h`. The [`sweep` job](./cron-jobs.md#sweep) makes the delayed request, so it must run on a schedule

Event | Action
--- | ---
`pull_request` `opened` | request `request_count` reviewers, unless the PR is a draft and `ignore_drafts` is on, or the author is in `ignore_authors`
`pull_request` `ready_for_review` | the same, only while `ignore_drafts` is on
`issue_comment` [`/auto-cc`](./commands.md) | the same, on any open pull request, ignoring `ignore_drafts` and `ignore_authors`

Candidates are the union of `reviewers` (plus `approvers` unless `exclude_approvers`) of
every OWNERS file covering a changed file, minus the author, the already requested
reviewers, the assignees and anyone who has already submitted a review (GitHub drops a
reviewer from the requested list once they review). Like Prow, each candidate is weighted by the number of changed
files they cover: the request is filled from the best-covering candidates first and drawn at
random among equals. With `max_request_count`, `request_count` is reduced so that the
already requested reviewers and teams plus the new ones do not exceed it. Nobody left to request is a
debug-logged no-op. When GitHub refuses the request with a `422` (one login cannot be asked, for
example a reviewer who is not a collaborator), each reviewer is requested on their own: the ones
GitHub refuses are logged as warnings and the run fails only when it refuses every one. Any
other refused request fails the run. No comment is posted.

With `delay` the `opened` and `ready_for_review` handlers request nothing and log that the
request is deferred. Each [`sweep`](./cron-jobs.md#sweep) run then requests reviewers on every
pull request whose review clock started between `now − delay − lookback` and `now − delay` and
that nobody has been asked to review yet. The clock starts at `opened`, or at the last
`ready_for_review` when `ignore_drafts` is on (one timeline read per such pull request). The
sweep's list reaches back the extra `delay`, so a pull request nobody touched since it opened is
still found; those older pull requests get this step only. Install the sweep job even under
`pull_request_target`; its other steps are idempotent. A request lands up to one sweep interval
after it is due, plus GitHub's scheduling delay. The sweep does not catch up any further back:
when the schedule misses runs for longer than `lookback`, a pull request whose review clock
expired before `now − delay − lookback` without a sweep seeing it is never requested by this
step. Size `lookback` (capped at 24h) to the longest outage to ride out, or request reviewers by
hand or with `/auto-cc`. `/auto-cc` is never delayed.

```yaml
blunderbuss:
  delay: 1h
```

The workflow token needs `pull-requests: write` and the workflow must subscribe to
`ready_for_review` for drafts; see [events](./events.md#issues-and-pull_request).

### `approve`

Settings of the [`/approve` plugin](./commands.md#approve), which only acts on repositories
with [OWNERS files](./commands.md#owners). Every field is a boolean; anything else fails the run.

Field | Default | Meaning
--- | --- | ---
`require_self_approval` | `false` | `false`: the PR author implicitly approves every changed file their OWNERS entries cover (Prow's default). `true`: the author never counts, implicitly or through `/approve`
`ignore_review_state` | `false` | `true`: GitHub reviews neither add (`APPROVED`) nor remove (`CHANGES_REQUESTED`) approvers
`lgtm_acts_as_approve` | `false` | `true`: `/lgtm` counts as `/approve` and `/lgtm cancel` as `/approve cancel` when computing approval; the `lgtm` label is unaffected
`github_review` | `false` | `true`: while the PR carries `approved`, the token keeps an `APPROVE` review on the PR's head commit, and dismisses it when `approved` goes away, so that a required approving review is met by the Prow decision ([mirrored review](./commands.md#mirroring-approved-as-a-github-review)). Needs "Allow GitHub Actions to create and approve pull requests" with `GITHUB_TOKEN`; that setting is repo-wide and lets **any** workflow approve PRs with `GITHUB_TOKEN`, so a dedicated GitHub App or machine-user `token` is the safer setup ([repository setting](./automatic-merging.md#required-reviews-and-openssf-scorecard)). `false`: no review is written and no extra API call is made

> [!IMPORTANT]
> **`require_self_approval: true` is stricter than upstream Prow.** Here the PR author never
> counts toward approval, not even through an explicit `/approve`: someone else must approve
> every file. In Prow the same setting only turns off the *implicit* author approval, so the
> author can still approve by commenting `/approve`. Leave it `false` if you want Prow's
> behaviour of the author counting once they ask.

### `lgtm`

Field | Default | Meaning
--- | --- | ---
`bind_to_commit` | `true` | `/lgtm` (and a hand-applied `lgtm` label under `pull_request`/`pull_request_target`) records the PR's head commit as a `prow/lgtm` commit status, and every merge path merges only while the head still carries it; a stale `lgtm` is removed with a comment. Needs `statuses: write`. `false`: label-only semantics, no status is written or read ([automatic merging](./automatic-merging.md#lgtm-is-bound-to-a-commit))

### `sweep`

Field | Default | Meaning
--- | --- | ---
`lookback` | `1h` | how far back a pull request's `updated_at` may be for the [`sweep` job](./cron-jobs.md#sweep) to evaluate it; a Go style duration (`30m`, `2h`), longer than `0`, capped at `24h`

### `authorization`

Who may run the label commands, `/hold`, `/close` and the review commands. Every field is
optional and the defaults are the gates the commands always had, so a repository without this
section behaves as before. Like the rest of the file it is read from the default branch, so a
pull request cannot add its own author to `users`, unless the [`config` input](#the-config-input)
points at a `@ref` or an https URL (chosen by the workflow author).

Field | Default | Meaning
--- | --- | ---
`labels` | `anyone` | the [label commands](./commands.md): `/area`, `/kind`, `/priority`, `/label`, `/lifecycle`, `/stage`, `/status`, `/help`, `/good-first-issue`, every dynamic `/<key>` (`/triage`) and all their `/remove-` forms
`hold` | `anyone` | `/hold`, `/hold cancel`, `/unhold`, `/remove-hold`
`close` | `collaborators` | `/close`, `/close not-planned`, `/reopen`; the issue or PR author is always allowed
`review` | `members` | `/lgtm`, `/approve`, `/retest`, `/test`, `/ok-to-test` and their cancel forms, **on repositories without OWNERS files only** (for issues: without a root OWNERS file); `members` or `trusted`
`users` | `[]` | further trusted GitHub logins, compared case-insensitively

Who passes | Policy | Accepted by
--- | --- | ---
everybody, with no API call | `anyone` | `labels`, `hold`, `close`
repository collaborators | `collaborators` | `labels`, `hold`, `close`
org members and collaborators | `members` | `labels`, `hold`, `close`, `review`
`users`, org members, collaborators, and the `reviewers` and `approvers` of the root `OWNERS` file of the default branch | `trusted` | `labels`, `hold`, `close`, `review`

Checks run cheapest first and stop at the first that passes: `users` (no API call), org
membership, the collaborator check, then the root `OWNERS` file. `/close` and `/reopen` keep
their order (author, then collaborator) and read this section only when both refuse; the review
commands keep theirs (org member and collaborator) and read it only when both refuse. Any other
value fails the run; `review` accepts neither `anyone` nor `collaborators`, so this section never
widens who may merge beyond members, collaborators and `users`.

`review` only applies where the org-member/collaborator fallback does, on a repository without
any [OWNERS file](./commands.md#owners). Where OWNERS files exist they alone decide `/lgtm`,
`/approve` and the trigger commands, `users` grants nothing there, and `review: trusted` is a
no-op. Without OWNERS files the OWNERS part of `trusted` is moot, so `review: trusted` admits
`users`, org members and collaborators.

`users` is the one key that does not follow the repository-over-organization rule: the
organization and repository lists are **unioned** (duplicates dropped, case-insensitively), so a
repository can add its own triagers without copying the organization's. The organization tier
supplies defaults, not floors: a repository can set any key looser than the organization does,
and `users` can only grow. Organizations that need enforcement should use GitHub rulesets
(code-owner review, required teams, disallowing GitHub Actions approvals).

A refused label command or `/hold` fails the run with
`<user> is not authorized to run <command>: authorization.<key> is <policy>`, writes no label and
posts no comment; a refused `/close` or `/reopen` fails the run with
`<user> is not authorized to close this issue` (or `reopen`); when the configuration cannot
be loaded they log a warning and admit only the author and collaborators, while the label commands and `/hold` fail
the run when it cannot be loaded; a refused review command replies and fails the run as it always
did, with `<user> is not a org member, collaborator or listed in authorization.users` under
`review: trusted` ([not authorized](./commands.md#what-happens-when-you-are-not-authorized)). When
the configuration cannot be loaded on that path, a warning is logged and the refusal falls back to
the `members` message, so the configuration error never reaches the public comment.

> [!WARNING]
> Do not add an OWNERS file just to grant triage through `trusted`. Once a repository has any
> OWNERS file, `/lgtm` and `/approve` are authorized by OWNERS alone (org members it does not list
> lose them), the [`tide.labels`](#tide) default becomes `[lgtm, approved]`,
> [blunderbuss](#blunderbuss) requests reviews from the listed people and the
> [approve plugin](./commands.md#approve) posts `[APPROVALNOTIFIER]` comments. Use `users` instead.

When `labels` is not `anyone`, a [`require_matching_label`](#require_matching_label)
`missing_comment` should not tell authors to run label commands such as `/kind` they may no longer
run.

### `cla`

Has every commit author of a pull request sign a Contributor License Agreement, and records
the signatures itself: a contributor signs by commenting a fixed phrase on the pull request, and
the bot adds them to a signatures file in a repository of your choosing. No EasyCLA, CLA
Assistant or other service is involved; the file keeps CLA Assistant's `signedContributors`
format, so an existing one carries over as it is.

Switch it on by adding `/check-cla` to the `prow-commands` input (`PROW_COMMANDS` for the
[GitHub App](./github-app.md)). Like `/meow` it is not in the default list, so a repository that
does not use it reads no configuration on its pushes and conversation comments.

```yaml
cla:
  signatures: your-org/cla:cla/signatures.json@main
  document: https://github.com/your-org/cla/blob/main/CLA.md
  ignore: [dependabot]
  domains: [percona.com]
tide:
  labels: [lgtm, approved, 'cla: yes']
```

Field | Default | Meaning
--- | --- | ---
`signatures` | unset | where the signatures live: `owner/repo:path[@branch]`, read and written with `github-token`, or an `https://` URL, fetched anonymously and read-only (nobody can sign); unset turns the check off
`document` | unset | the CLA text, an `https://` URL the bot's comment links to
`label_prefix` | `cla` | the check applies `<label_prefix>: yes` or `<label_prefix>: no` and removes the other
`ignore` | `[]` | commit authors that need no signature, compared case-insensitively
`domains` | `[]` | email domains covered by a corporate CLA: a commit passes when its author email is at one of them, compared case-insensitively. `example.com` covers `a@example.com` only; `*.example.com` covers `a@eng.example.com` but not `a@example.com`. A leading `@` is dropped
`allow_bots` | `true` | commits authored by a GitHub App (`dependabot[bot]`, `github-actions[bot]`) need no signature
`instructions` | unset | appended to the comment that names the missing signatures, ex: whom to ask about a corporate CLA
`exempt_label` | unset | a label that waives the check, ex: `upstream` for pull requests that bring in another project's code. It counts only while the last person to add it is an approver or reviewer in an OWNERS file covering the pull request's changes; see [Exempting a pull request](#exempting-a-pull-request)

#### Checking

The check runs on `opened`, `reopened` and `synchronize`, after a signature, on
[`/check-cla`](./commands.md) and in the [`sweep` job](./cron-jobs.md#sweep). For each commit of
the pull request it reads the GitHub account the API links the author to:

- a signed author, an `ignore`d one, one whose author email is at one of `domains` or, while
  `allow_bots` holds, a GitHub App passes;
- an author with no signature fails, and is @-mentioned in the comment;
- a commit whose author email is linked to no GitHub account fails: there is nobody to look up;
- a pull request with 250 or more commits fails, since the API lists no more than 250.

The verdict becomes the label and a `prow/cla` commit status on the head commit (`success` or
`failure`). Gate merges with either: add `<label_prefix>: yes` to [`tide.labels`](#tide)
(which replaces the default list, so name `lgtm` and `approved` too), or require the `prow/cla`
status in branch protection. On failure the bot comments once per set of missing authors (a
push that changes nothing about who is missing posts nothing new), links `document` and quotes
the sign phrase.

#### Exempting a pull request

Some pull requests carry commits whose authors will never sign, such as a merge from the
upstream project a repository is forked from. With `exempt_label` set, an owner waives the check
for one by adding that label:

```yaml
cla:
  signatures: your-org/cla:cla/signatures.json@main
  exempt_label: upstream
```

The check then reads who last added the label (the issue's events). When that person is an
approver or reviewer, directly or through a team, in an OWNERS file of the base branch covering
any of the pull request's changed files, the pull request gets `<label_prefix>: yes` and a
`success` status saying who waived it, without reading the commits or mentioning their authors.
Anyone else's label waives nothing: the commits are checked as usual. Adding or removing the
label re-checks the pull request, and so does every later push, so the waiver lasts as long as
the label. To skip the comment that @-mentions the upstream authors altogether, add the label
when opening the pull request (`gh pr create --label upstream`).

#### Signing

A contributor signs by commenting, on the pull request, exactly:

```text
I have read the CLA Document and I hereby sign the CLA
```

the phrase CLA Assistant asks for. Case, line breaks and a final `.` do not matter; any other
text in the comment does, so a comment that quotes the phrase in a question does not sign. Only
a new comment on an open pull request counts, edits do not, and only from someone GitHub lists
as the author of one of its commits; anyone else gets a reply saying the comment was not
recorded. A comment that is not the phrase costs no API call.

The bot then commits `@<login> has signed the CLA in <owner>/<repo>#<n>` to the signatures file
on the `@branch` (the default branch without one), appending

```json
{ "name": "octocat", "id": 583231, "comment_id": 1234567890, "created_at": "2026-11-23T19:00:00Z", "repoId": 186853002, "pullRequestNo": 42 }
```

to `signedContributors` (or to the top-level list), keeping every other entry and key as it is,
and re-checks the pull request and the merge gate. Someone who has signed already is not
added twice. When two people sign at once, the write that loses the race is refused by GitHub
and retried, up to three times. Signing needs a JSON file; YAML files are read-only.

The signatures file can also hold people the bot never asked: an entry is a login, or a mapping
with a numeric `id` and/or a `login` (or `name`), such as the `"body": "Corp CLA: ..."` entries
added by hand. An entry with an `id` matches the GitHub account with that id only, so a renamed
account still matches and someone who later takes over the old login does not; an entry without
one matches by login.

> [!WARNING]
> `domains` trusts the email written into the commit, which its author chooses. The check only
> accepts it on a commit GitHub has linked to an account, that is, once the address was added
> to that account, but GitHub does not reliably require that address to be verified (and
> Enterprise Managed Users' addresses start out unverified), and an employee who leaves keeps
> the address on their account until they remove it. Use `domains` where a corporate CLA says
> its employees are covered and that level of assurance is acceptable; list people by `id` in
> the signatures file otherwise.

#### Permissions

`github-token` needs `pull-requests: write` (labels, comments) and `statuses: write` here, and
`contents: write` on the repository that holds the signatures. The workflow's `GITHUB_TOKEN`
reaches no other repository, so a signatures file elsewhere needs a GitHub App installation
token covering both repositories (or the GitHub App mode, installed on both), or a fine-grained
token granted both. Since the file is the record of who agreed, protect it: limit who can push
to that branch other than the token, and keep the signing comments, which the entries point to
by `comment_id`, from being deleted. The [`label-sync` job](./cron-jobs.md#label-sync) creates
both labels.

### `owners-label`

No configuration. Whenever a pull request is `opened`, `reopened` or `synchronize`d the
`labels:` of the OWNERS files covering its changed files are added; see
[labeling](./labeling.md#labels-from-owners-files). The labels must already exist in the
repository — declare them in a `labels` section for the [`label-sync` job](#the-label-catalogue)
or create them by hand.

Unknown top level keys are ignored and logged once at debug level.

## Legacy `.prowlabels.yaml`

The pre-existing format is a flat map of label sections and is still accepted at every
path, including `prow.yaml`:

```yaml
area:
  - bug

labels:
  - documentation

triage:
  values: [accepted, needs-information]
  exclusive: true
```

Both forms share one parser. The top level `labels` key decides which form a document is:

`labels` is | Form | The `/label` allowlist is
--- | --- | ---
a **list** | legacy: every top level key is a label section | the top level `labels` list
a **mapping** | new: `require_matching_label`, `tide`, `hold`, `blunderbuss`, `approve`, `lgtm`, `sweep`, `authorization`, `cla` may sit alongside | `labels.labels`
absent, and `require_matching_label`, `tide`, `hold`, `blunderbuss`, `approve`, `lgtm`, `sweep`, `authorization` or `cla` is present | new | `labels.labels`
absent otherwise | legacy | none

```yaml
# legacy: /label may apply 'documentation'
labels:
  - documentation
kind:
  - bug
```

```yaml
# new: the same allowlist, nested
labels:
  labels:
    - documentation
  kind:
    - bug
```

In a legacy document every key must be a valid label section; anything else fails with
`<key>: yaml malformed, expected a list of values or { values: [...], exclusive: bool }`.

## Merge rules

Organization (or explicit source) first, repository on top.

Key | Rule
--- | ---
`labels` | per section: a repository section replaces the organization section of the same name; other organization sections survive
`require_matching_label` | lists concatenate, organization rules first
`tide`, `hold`, `blunderbuss`, `approve`, `lgtm`, `sweep`, `authorization`, `cla` | shallow merge; a repository field wins
`authorization.users` | lists union, organization logins first, duplicates dropped case-insensitively

```yaml
# <owner>/.project prow.yaml
labels:
  kind: [bug, cleanup]
  area: [api]
```

```yaml
# <repo> .github/prow.yaml
labels:
  kind: [docs]
```

The repository sees `kind: [docs]` and `area: [api]`.
