# Documentation

For any change a user or contributor would notice, and for plans and mockups.

## README upkeep (mandatory)

`README.md` is the project's public front page, so it has to match the app.
Before opening a PR, check the README against your change and update it in
the **same PR** when you add, remove or rename a feature, a control or a setting;
change a command, script, port, environment variable or image tag; or change
what is stored where. Keep its style: plain user-facing wording, no internal
jargon. If nothing in the README is affected, strike it through in the PR checklist.
The agent docs (every `AGENTS.md` and `docs/agents/`) and `docs/deploy/`
(deployment guides) follow the same rule.

## Working docs stay out of the repo

Plans, specs, design mockups and screenshots are working documents: write them
locally (`docs/plan.md`, `docs/superpowers/` and `.superpowers/` are
git-ignored) or in the issue/PR, never commit them. What outlives the work goes
into the README, the agent docs (`AGENTS.md` files, `docs/agents/`) or `docs/deploy/`; planned work is tracked in issues.
