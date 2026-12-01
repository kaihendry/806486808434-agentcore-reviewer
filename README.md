# AgentCore reviewer for kaihendry/example

Every change to `main` in `kaihendry/example` goes through a pull request. GitHub requires the **AgentCore review** check from the installed GitHub App. A successful review triggers a squash merge of the exact commit reviewed. A failed check keeps the PR open and blocks merging until an updated revision passes. [Branch ruleset](https://github.com/kaihendry/example/rules/28460742)

GitHub sends PR events through the repository webhook and check re-run requests through the GitHub App webhook. Both send signed requests to the same Lambda function URL. The receiver verifies the signature and puts the PR number and commit SHAs on an SQS FIFO queue. A worker fetches the diff from GitHub, checks it against GitHub’s file and line counts, and sends it to Claude Sonnet 5.5 on Bedrock through AgentCore Runtime. Before posting, the worker checks the PR’s head and base again. The service runs in AWS account `806486808434`, region `eu-west-1`.

## Set up the target repository

In the example repository, open **Settings → Rules → Rulesets** and select **Require a PR and AgentCore review on main** to see the rules GitHub enforces before merging.

![GitHub’s Rulesets page lists the active AgentCore ruleset with four rules targeting one branch.](docs/images/github-rulesets.png)

1. The example repository started empty. Its first commit created `main` with `.github/CODEOWNERS` containing `* @kaihendry`. This gave subsequent PRs a base branch. [Initial commit](https://github.com/kaihendry/example/commit/fca40ad6ee19235e3f4d9b55adbf2fb0d4c7e223)
2. In **Settings → Rules → Rulesets**, create an active branch ruleset targeting `main`. Leave the bypass list empty, require a PR with one approving review, dismiss stale approvals when the diff changes, block force pushes, and restrict deletion.
3. The original approval-based deployment cleared **Require review from Code Owners** so the app could approve. Its code is tagged `approval-based-checkpoint`. During migration, keep the one-approval rule until the worker publishes its first check. Then apply the status-check rule under **Connect GitHub** below.

## Deploy the reviewer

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
npm run build --prefix agentcore/cdk
agentcore deploy --target default --skip-bootstrap
agentcore status
```

The target account and region already had a `CDKToolkit` stack, so the deployment used `--skip-bootstrap`. The target is recorded in `agentcore/aws-targets.json`. Subsequent deployments use the same command and update the CloudFormation stack `AgentCore-ExampleReviewer-default`.

## Connect GitHub

1. **Register the review identity once.** Run `python3 setup/register_app.py` and open the loopback URL it prints on the same machine. Click **Register**, choose the `kaihendry` account, and enter the app name. The installed name is `806486808434-agentcore-reviewer`. The callback stores the app ID, slug, and private key in AWS Secrets Manager under `example-reviewer/github-app`.
2. **Install the app.** On GitHub, choose **Only select repositories → example**. The app requests read/write access to **Checks**, **Contents**, and **Pull requests**, plus read access to metadata. For an existing installation, save **Checks → Read and write** under the app’s **Permissions & events**, then accept the update from the installation’s **Review request**.
3. **Connect the event source.** Run `python3 setup/connect_hook.py`. It reads the deployed Lambda URL and signing secret, then creates or updates the repository webhook for `pull_request` events. In **Settings → Webhooks → Recent deliveries**, a successful ping returns HTTP 200. An eligible PR event returns HTTP 202 when AWS queues it.
4. **Connect the app webhook for re-runs.** Run `node setup/connect_app_hook.mjs` with the same AWS profile. It configures the app’s webhook URL and signing secret from the stack. For an app originally registered without a webhook, first open its **General → Webhook** settings, select **Active**, enter the stack’s `WebhookUrl`, and save. The script supplies the secret. GitHub sends `check_run.rerequested` and `check_suite.rerequested` to the app under its Checks write permission. Inspect deliveries under the app’s **Advanced → Recent deliveries**. [GitHub webhook events](https://docs.github.com/en/webhooks/webhook-events-and-payloads#check_run)
5. **Require the check.** Deliver a PR event to the deployed worker. To backfill an open PR, use **Redeliver** on its most recent eligible webhook delivery. Once the app publishes a completed check, run `python3 setup/require_check.py RULESET_ID CHECK_RUN_ID` with the two numeric GitHub IDs. This updates the existing PR ruleset in one request, sets the approving review count to zero and pins the required check to the app ID. For this deployment the ruleset ID is `28460742`.

The webhook signing secret and the app private key are held in AWS Secrets Manager. The receiver verifies both webhook sources with the signing secret. The worker authenticates to GitHub using a short-lived app installation token scoped to the example repository.

On an eligible webhook the worker opens a check on the PR head. It records a success for approval, a failure for withheld approval, or an interrupted check if inference fails. Each push gets its own check on the new SHA. Click **Re-run** on the check, or **Re-run all checks** on its suite, to request a fresh model review of the current PR head. Each click creates a new check run with its own usage and cost. A retry of the same delivery reuses the result. The worker updates one comment in the PR conversation with the latest verdict and a link to the check. Older check runs remain on their respective commits. After the replacement comment is visible, the worker collapses its legacy submitted reviews as outdated.

Each review includes a short finding, a Mermaid flowchart of the changed path, the Bedrock model ID, and the input and output token counts returned by Bedrock. The estimated USD model cost covers that inference call at regional on-demand list prices. The rates for Claude Sonnet 5.5 in Ireland are $2.20 per million input tokens and $11.00 per million output tokens (AWS Price List, 2026-12-01). Infrastructure and account-specific billing adjustments are separate.

## Verify a review

Open a non-draft PR against `main`, mark a draft ready for review, or push a new commit. The Checks tab shows the result for the current head. For the duplicate-cursor regression in PR #3, the following command shows the required check and its conclusion.

```sh
gh pr checks 3 --required --repo kaihendry/example
gh pr view 3 --repo kaihendry/example --json headRefOid,mergeStateStatus
```

During the migration, GitHub blocked the documentation PR while its check was missing. Once the check passed, the app squash-merged it as `3b74e89`. The pagination change in PR #3 failed because its page includes the cursor value again. [Passing check](https://github.com/kaihendry/example/pull/1/checks?check_run_id=142636603140) · [Squash commit](https://github.com/kaihendry/example/commit/3b74e89efa07edca1f3ad6dcf971f7f611767aab) · [Failing check](https://github.com/kaihendry/example/pull/3/checks?check_run_id=142636325598)

The worker fetches the current head and base before recording a verdict and before squash-merging. It sends the reviewed head SHA in the merge request. A retry for the same head and base reuses a completed verdict, so retrying a blocked merge also reuses the model result. Infrastructure failures retry through SQS. The CloudFormation outputs include `WorkerName` for the CloudWatch log and `DeadLetterQueueUrl` for jobs that exhausted their retries. After fixing an infrastructure failure, redeliver the webhook. To address a failed review, push a fix.
