# AgentCore reviewer for kaihendry/example

Every change to `main` in `kaihendry/example` goes through an up-to-date pull request. GitHub requires **AgentCore review** from the reviewer app and **Pagination doctest** from GitHub Actions. The app can pass its check on a model approval or an explicit, eligible human override of a held review. It requests a squash merge of the exact reviewed head. GitHub allows the merge once both checks pass. A new commit runs both checks again. [Branch ruleset](https://github.com/kaihendry/example/rules/28460742)

## Respond to an AgentCore review

Open the PR’s **Conversation** tab and read the reviewer app’s summary. The app updates that same comment after each review and links to the check for the commit it reviewed. Replies, inline comments, and @mentions stay in the human discussion. To give the agent context, put it near the top of the PR description. The agent reads the diff, the title, and the first 4,000 characters of the description.

- **To fix the change**, commit the fix and push it to the branch of the open PR. **AgentCore review** and **Pagination doctest** run automatically on the new commit. If the PR is a draft, click **Ready for review** when you want the agent to assess it.
- **To challenge a finding on the same commit**, go to **Conversation**, open the **…** menu on the PR description, choose **Edit**, and save your explanation. Point to evidence in the diff, such as the test that defines what the next page should return. Then open **Checks → AgentCore review** for the latest commit and click **Re-run**. Saving the description alone reuses the completed verdict. The explicit re-run reads the updated description and includes the previous model finding for that commit, when available. [Example Checks tab](https://github.com/kaihendry/example/pull/3/checks)
- **If the app says it could not inspect the diff**, re-running the same binary or oversized change will hit the same limit. Split a large diff, or ask an eligible human reviewer to inspect the files and decide whether to override. [Override a held review](#override-a-held-review)

Check **Conversation** for the updated finding or **Checks** for both results. A hold leaves the PR open. Once both required checks pass and the branch is up to date, the app automatically squash-merges the reviewed commit.

## Set up the target repository

In the example repository, open **Settings → Rules → Rulesets** and select **Require a PR and AgentCore review on main** to see the rules GitHub enforces before merging.

![GitHub’s Rulesets page lists the active AgentCore ruleset with four rules targeting one branch.](docs/images/github-rulesets.png)

1. The example repository started empty. Its first commit created `main` with `.github/CODEOWNERS` containing `* @kaihendry`. This gave subsequent PRs a base branch. [Initial commit](https://github.com/kaihendry/example/commit/fca40ad6ee19235e3f4d9b55adbf2fb0d4c7e223)
2. In **Settings → Rules → Rulesets**, create an active branch ruleset targeting `main`. Leave the bypass list empty, require a PR with one approving review, dismiss stale approvals when the diff changes, block force pushes, and restrict deletion.
3. The original approval-based deployment cleared **Require review from Code Owners** so the app could approve. Its code is tagged `approval-based-checkpoint`. During migration, keep the one-approval rule until the worker publishes its first check. Then apply the status-check rule under **Connect GitHub** below.

## Deploy the reviewer

The GitHub App sends pull request events, submitted or updated reviews, and check re-run requests to one Lambda function URL. The receiver verifies the webhook signature and enqueues work on an SQS FIFO queue. The worker verifies the diff against GitHub’s file and line counts and asks Claude Sonnet 5.5 to review it through AgentCore Runtime. GitHub Actions runs the executable pagination examples against the proposed merge. The reviewer runs in AWS account `806486808434`, region `eu-west-1`. [Doctest workflow](https://github.com/kaihendry/example/blob/main/.github/workflows/pagination.yml)

The original project was scaffolded with AgentCore CLI 1.4.0 using `agentcore create --name ExampleReviewer --template agent-python-minimal --skip-git --skip-install`. This repository includes that scaffold, the Python review entrypoint in `app/agent/main.py`, the Lambda handlers in `webhook/`, and the AWS resource definitions in `agentcore/cdk/lib/cdk-stack.ts`.

From the repository root, use an authenticated AWS CLI profile for the target account and a GitHub CLI login with admin access to `kaihendry/example`. The build uses Node.js, npm, Python 3, uv, and the AgentCore CLI.

```sh
export AWS_PROFILE=agentcore
export AWS_REGION=eu-west-1
aws sts get-caller-identity --query Account --output text  # 806486808434
gh repo view kaihendry/example --json viewerPermission   # ADMIN

npm ci --prefix webhook
npm ci --prefix agentcore/cdk
npm test --prefix webhook
python3 -B -m unittest discover -s app/agent -p 'test*.py'
npm run build --prefix agentcore/cdk
agentcore deploy --target default --skip-bootstrap
agentcore status
```

The target account and region already had a `CDKToolkit` stack, so the deployment used `--skip-bootstrap`. The target is recorded in `agentcore/aws-targets.json`. Subsequent deployments use the same command and update the CloudFormation stack `AgentCore-ExampleReviewer-default`.

## Connect GitHub

1. **Register the review identity once.** Run `python3 setup/register_app.py` and open the loopback URL it prints on the same machine. Click **Register**, choose the `kaihendry` account, and enter the app name. The installed name is `806486808434-agentcore-reviewer`. The callback stores the app ID, slug, and private key in AWS Secrets Manager under `example-reviewer/github-app`.
2. **Install the app.** On GitHub, choose **Only select repositories → example**. The app requests read/write access to **Checks**, **Contents**, and **Pull requests**, plus read access to metadata. For an existing installation, save **Checks → Read and write** under the app’s **Permissions & events**, then accept the update from the installation’s **Review request**.
3. **Connect the app webhook.** Run `node setup/connect_app_hook.mjs` with the same AWS profile. It configures the app’s webhook URL and signing secret from the stack. For an existing registration, select **Pull request** and **Pull request review** under **Permissions & events → Subscribe to events**. If the app has no webhook yet, enable **Active** under **General → Webhook**, enter the stack’s `WebhookUrl`, and save. The script supplies the secret. The Checks write permission also delivers check and suite re-run requests. In **Advanced → Recent deliveries**, an eligible PR event returns HTTP 202 after AWS queues it. When migrating from a repository webhook, verify one such app delivery, then deactivate the old hook. [GitHub webhook events](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request)
4. **Require both checks.** Install the [pagination workflow](https://github.com/kaihendry/example/blob/main/.github/workflows/pagination.yml) in the target repository. Once both checks have run on a PR, run `python3 setup/require_check.py RULESET_ID AGENTCORE_CHECK_RUN_ID`. The script finds the latest completed doctest job, or accepts its check run ID as a third argument. It pins the two checks to their respective apps, requires the latest base branch, and sets the approving review count to zero. This deployment uses ruleset `28460742`.

AWS Secrets Manager stores the webhook signing secret and the app private key. The worker authenticates to GitHub with a short-lived app installation token scoped to the example repository.

The reviewer treats the diff, title, description, and prior finding as untrusted input. A model call that fails or returns an unusable verdict marks the check as interrupted and retries through SQS. Both **Re-run** on the agent check and **Re-run all checks** for the reviewer app request a fresh assessment of the current PR head. [GitHub’s guide to re-running app checks](https://docs.github.com/en/apps/creating-github-apps/writing-code-for-a-github-app/building-ci-checks-with-a-github-app#step-13-update-a-check-run)

Each review includes a short finding, a Mermaid flowchart of the changed path, the Bedrock model ID, and the input and output token counts returned by Bedrock. The estimated USD model cost covers that inference call at regional on-demand list prices. The rates for Claude Sonnet 5.5 in Ireland are $2.20 per million input tokens and $11.00 per million output tokens (AWS Price List, 2026-12-01). Infrastructure and account-specific billing adjustments are separate.

## Override a held review

A human with write access to `kaihendry/example`, other than the PR author, can accept a change the agent has reviewed and held. Inspect the PR’s current commit, open **Files changed → Review changes → Approve**, and start the review body with the command and a reason on the same line. For example, after inspecting a diagram:

```text
/override-agentcore I inspected the rendered diagram and verified it matches the documented branch rules.
```

The app checks the reviewer’s current repository access and the commit recorded on their submitted approval. An ordinary approval does not activate the override. The check and the PR comment identify the reviewer and record the reason alongside the agent’s finding. A new commit requires a new decision. If the approval is withdrawn while the PR is still open, the app re-evaluates the check. A successful override can trigger the same automatic squash merge as a model approval.

The ruleset still requires the app’s check, the independent pagination doctest, and an up-to-date branch. A human override grants no ruleset bypass. For a model or service interruption, use the normal retry path.

## Verify a review

Open a non-draft PR against `main`, mark a draft ready for review, or push a new commit. The Checks tab shows the result for the current head. For the duplicate-cursor regression in PR #3, the following commands show both required checks and the branch’s merge state.

```sh
gh pr checks 3 --required --repo kaihendry/example
gh pr view 3 --repo kaihendry/example --json headRefOid,mergeStateStatus
```

During the migration, GitHub blocked the documentation PR while its check was missing. Once the check passed, the app squash-merged it as `3b74e89`. The pagination change in PR #3 failed because its page includes the cursor value again. [Passing check](https://github.com/kaihendry/example/pull/1/checks?check_run_id=142636603140) · [Squash commit](https://github.com/kaihendry/example/commit/3b74e89efa07edca1f3ad6dcf971f7f611767aab) · [Failing check](https://github.com/kaihendry/example/pull/3/checks?check_run_id=142636325598)

The worker checks the PR head and target branch before publishing a verdict and before requesting a squash merge. Its merge request includes the reviewed head SHA. A delivery retry for the same PR and head reuses the completed verdict. If the doctest is still running, SQS retries the merge. The queue visibility timeout is 12 minutes. Infrastructure failures retry through SQS. The CloudFormation outputs include `WorkerName` for the CloudWatch log and `DeadLetterQueueUrl` for jobs that exhausted their retries. After fixing an infrastructure failure, re-run the check or redeliver the app webhook. If GitHub reports the branch is behind, update the PR branch with the latest main to trigger fresh checks.
