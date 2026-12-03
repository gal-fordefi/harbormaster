# Target environment (ported from PR Ops)

PR Ops tracks, per PR, which environment its deployment ends in
(`staging`, `pre`, `production`, or `none`) and stops following the
deployment once the merge reaches that environment. Harbormaster now does
the same for development tasks, on top of the existing deployment pipeline
(`repositories.<id>.deployment.environments`) and the `version-endpoint`
source.

## Behaviour

- **Where it comes from.** A line `target-env: <env>` in the PR body
  (case-insensitive; `target_env`, `target env` also match), or a
  `target-env:<env>` label (`target-env/<env>` and `target-env=<env>` too).
  The body wins over a label. The tag is kept on `task.pr.targetEnvironment`
  and offered to automations as `facts.github.targetEnvironment` (null when
  absent).
- **Per-task override.** `harbormaster target-env <env>` (inside a task
  session, or `--task <id>`) sets it on the task; `--clear` removes it;
  no argument shows the current value and where it came from. Core command:
  `setTaskTargetEnvironment(taskId, target | null)`, persisted as
  `task.targetEnvironment`. The override wins over the PR's tag.
- **What automations see.** `task.targetEnvironment` is the resolved value:
  an environment id of the task's repository pipeline, `"none"`, or null
  (nothing set, or a name that matches no environment). The `harbormaster`
  source emits `targetEnvironmentChanged` when the override changes, and the
  `version-endpoint` source adds `targetReached` (true once the merge is
  deployed at or past the target) only when the task has a target in its
  pipeline.
- **Default automations (development type).**
  - *Merged, no deploy* (`pr-merged-no-deploy`): target `none` and the PR
    merged: the task goes straight to Done instead of Deploying.
  - *Target deployed* (`deploy-land-target`): while Deploying, once the
    version endpoint shows the merge in the target environment, land the
    task. Like *Fully deployed*, this never force-deletes the worktree (a
    dirty worktree stays with the usual "deployed and ready to land"
    warning).
  - *PR merged* skips target `none`; *Stage deployed* stops at the target.
  - No target: exactly today's behaviour (deploy through the whole
    pipeline). The version-endpoint scan is unchanged, so it still never
    crosses a manual (hookless) gate: a target behind a manual gate is
    reached only after someone advances the task past the gate.

## Configuration

Names resolve against the repository's environments in this order: `none`;
an exact environment id (case-insensitive); an entry in the environment's
new optional `aliases` list; then the environment's id or label read as
`production` / `pre` / `staging` (`prod`, `pre-prod`, `preprod`, `stage`,
`non-prod`, `nonprod` are the PR Ops aliases). Pipelines whose ids or labels
already say Production / Preprod / Staging need no configuration; others
name theirs:

```json
"deployment": {
  "environments": [
    { "id": "eu", "label": "EU", "aliases": ["production"], "hook": "version-endpoint", "options": { "url": "…" } }
  ]
}
```

Setting an override validates against the pipeline (`Unknown target
environment "…"; expected one of: none, …`); a repository without a
pipeline accepts only the known names and `none`.

## Divergences from PR Ops

- No inference from changed files, repository names or the PR title, and no
  `production` default: an absent target means the whole pipeline, which is
  what Harbormaster already did.
- Labels are read as a second source (PR Ops read only the body).
- PR Ops' deploy strategies (GitHub Actions runs, bundle checks) are not
  ported; reaching an environment is the `version-endpoint` source's job.

## Layering

Parsing, alias normalization and resolution are pure functions in
`engines/target-environment.ts`; the PR body and labels are read by
`access/github-pr-access.ts`; the override command lives in
`manager/target-environment-runtime.ts` (core-manager only wires it); the
resolved value is put on the automation task view in
`manager/automations-runtime.ts`. The CLI verb is the `target_env` user
operation (`tools/ops.ts`), not an agent tool: an agent sets a target by
writing the tag in its PR body.

## Limitations / follow-ups

- Shipped automation files are written only when missing, so existing users
  keep their current files: they get the new behaviour by pasting
  *Merged, no deploy* and *Target deployed* (and the two edited conditions)
  from the defaults. A one-time additive update would need its own
  migration.
- No UI control yet: the task header has no deploy/stage badge to hang it
  on. The command API is ready for one.
- An environment literally named `none` cannot be targeted (it means "no
  deployment").
