"""Require the reviewer and pagination checks on an up-to-date PR to main."""
import argparse
import json
import subprocess

REPO = "repos/kaihendry/example"

CHECK = "AgentCore review"
APP = "806486808434-agentcore-reviewer"
DOCTEST = "Pagination doctest"


def gh(path, *, update=None):
    args = ["gh", "api", path]
    if update is not None:
        args.extend(["--method", "PUT", "--input", "-"])
    return json.loads(subprocess.check_output(args, text=True, input=json.dumps(update) if update else None))


def required_check(run_id, name, app):
    run = gh(f"{REPO}/check-runs/{run_id}")
    if (run["name"] != name or run["app"]["slug"] != app or run["status"] != "completed"
            or run["conclusion"] not in {"success", "failure"}):
        raise SystemExit(f"Choose a completed {name} check run from {app}.")
    return {"context": name, "integration_id": run["app"]["id"]}


def latest_doctest():
    runs = gh(f"{REPO}/actions/workflows/pagination.yml/runs?event=pull_request&status=completed&per_page=1")
    for run in runs["workflow_runs"]:
        for job in gh(f"{REPO}/actions/runs/{run['id']}/jobs")["jobs"]:
            if job["name"] == DOCTEST:
                return job["check_run_url"].rsplit("/", 1)[-1]
    raise SystemExit("Run the pagination workflow on a PR before requiring it.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ruleset_id", type=int)
    parser.add_argument("check_run_id", type=int, help="a completed run from this reviewer")
    parser.add_argument("doctest_run_id", type=int, nargs="?", help="completed Pagination doctest check run")
    args = parser.parse_args()
    gates = [required_check(args.check_run_id, CHECK, APP),
             required_check(args.doctest_run_id or latest_doctest(), DOCTEST, "github-actions")]

    path = f"{REPO}/rulesets/{args.ruleset_id}"
    ruleset = gh(path)
    refs = ruleset["conditions"].get("ref_name", {})
    if (ruleset["target"] != "branch" or ruleset["enforcement"] != "active"
            or refs.get("include") != ["refs/heads/main"] or refs.get("exclude")
            or ruleset["bypass_actors"]):
        raise SystemExit("Expected an active main-only branch ruleset with an empty bypass list.")
    rules = ruleset["rules"]
    pull_request = next(rule for rule in rules if rule["type"] == "pull_request")
    pull_request["parameters"]["required_approving_review_count"] = 0
    checks = next((rule for rule in rules if rule["type"] == "required_status_checks"), None)
    if checks is None:
        checks = {"type": "required_status_checks", "parameters": {
            "required_status_checks": []}}
        rules.append(checks)
    checks["parameters"]["strict_required_status_checks_policy"] = True
    required = checks["parameters"]["required_status_checks"]
    required[:] = [check for check in required if check["context"] not in {CHECK, DOCTEST}]
    required.extend(gates)

    update = {key: ruleset[key] for key in ("target", "enforcement", "conditions", "bypass_actors", "rules")}
    update["name"] = "Require a PR and AgentCore review on main"
    saved = gh(path, update=update)
    print(f"Ruleset {saved['id']} requires an up-to-date branch, {CHECK}, and {DOCTEST}.")


if __name__ == "__main__":
    main()
