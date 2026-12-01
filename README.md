# AgentCore reviewer for kaihendry/example

Open a pull request against `main` in `kaihendry/example` to request a review. The GitHub App `806486808434-agentcore-reviewer[bot]` posts an approval on the reviewed commit or comments with its reason for withholding approval. On approval, the worker asks GitHub to squash-merge the exact reviewed head into `main`. A withheld review leaves the PR open for a fix or human review. A new head triggers a fresh review. The bot’s approval alone satisfied the rule on PR #1. [Verified review](https://github.com/kaihendry/example/pull/1#pullrequestreview-6129110048)

GitHub sends a signed repository webhook to a Lambda function URL. The receiver verifies the signature and puts the PR number and commit SHAs on an SQS FIFO queue. A worker fetches the diff from GitHub, checks it against GitHub’s file and line counts, and sends it to Claude Sonnet 5.5 on Bedrock through AgentCore Runtime. Before posting, the worker checks the PR’s head and base again. The service runs in AWS account `806486808434`, region `eu-west-1`.

## Set up the target repository

1. The example repository started empty. Its first commit created `main` with `.github/CODEOWNERS` containing `* @kaihendry`. This gave subsequent PRs a base branch. [Initial commit](https://github.com/kaihendry/example/commit/fca40ad6ee19235e3f4d9b55adbf2fb0d4c7e223)
2. In **Settings → Rules → Rulesets**, create an active branch ruleset targeting `main`. Leave the bypass list empty, require a PR with one approving review, dismiss stale approvals when the diff changes, block force pushes, and restrict deletion.
3. The first version required a code-owner review. To let the app’s approval satisfy the rule, clear **Require review from Code Owners** and keep the one-review requirement. GitHub still lists `@kaihendry` as the code owner. [Active ruleset](https://github.com/kaihendry/example/rules/28460742)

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
2. **Install the app.** On GitHub, choose **Only select repositories → example**. The app requests read/write access to **Contents** and **Pull requests**, plus read access to metadata. These are the permissions used by the bot whose approval counted on PR #1.
3. **Connect the event source.** Run `python3 setup/connect_hook.py`. It reads the deployed Lambda URL and signing secret, then creates or updates the repository webhook for `pull_request` events. In **Settings → Webhooks → Recent deliveries**, a successful ping returns HTTP 200. An eligible PR event returns HTTP 202 when AWS queues it.

Registration and installation are already complete for this deployment. The app authenticates the worker to GitHub, and the repository webhook authenticates GitHub deliveries to AWS. Both secrets are held in AWS Secrets Manager.

After the bot publishes a new verdict, it collapses its earlier reviews as **outdated**. The current verdict stays visible, and the earlier reviews can be expanded from the PR timeline.

Each review includes a short finding, a Mermaid flowchart of the changed path, the Bedrock model ID, and the input and output token counts returned by Bedrock. The estimated USD model cost covers that inference call at regional on-demand list prices. The rates for Claude Sonnet 5.5 in Ireland are $2.20 per million input tokens and $11.00 per million output tokens (AWS Price List, 2026-12-01). Infrastructure and account-specific billing adjustments are separate.

## Verify a review

Open a non-draft PR against `main`, mark a draft ready for review, or push a new commit to an open PR. To inspect the original verification PR, run the following command.

```sh
gh pr view 1 --repo kaihendry/example \
  --json headRefOid,reviewDecision,mergeStateStatus,reviews \
  --jq '{head: .headRefOid, reviewDecision, mergeStateStatus, reviews: [.reviews[] | {by: .author.login, state, commit: .commit.oid}]}'
```

On 2026-12-01, GitHub recorded the bot’s `APPROVED` review on head `9eb70f9` and reported `mergeStateStatus: CLEAN`. PR #2 exercised both merge outcomes. Its first revision returned a duplicate cursor value and stayed open after the bot withheld approval. The fix passed the doctest, received approval, and landed on main as one squash commit. [Test PR](https://github.com/kaihendry/example/pull/2) · [Squash commit](https://github.com/kaihendry/example/commit/96f4beb83a48635d49230ccbacb13af877eca333)

For a queued delivery with no review, inspect the worker log in CloudWatch. The stack outputs include `WorkerName` and `DeadLetterQueueUrl`. If GitHub blocks a merge, the job retries through SQS. A retry reuses an active bot approval for the same head and base. Failed jobs eventually move to the dead-letter queue. After correcting a failure, GitHub’s **Redeliver** action can queue the PR event again.
