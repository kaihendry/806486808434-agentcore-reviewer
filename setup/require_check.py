"""Require the installed reviewer's check in the existing main-branch PR ruleset."""
import argparse

from connect_hook import REPO, gh

CHECK = "AgentCore review"
APP = "806486808434-agentcore-reviewer"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ruleset_id", type=int)
    parser.add_argument("check_run_id", type=int, help="a completed run from this reviewer")
    args = parser.parse_args()
    run = gh(f"{REPO}/check-runs/{args.check_run_id}")
    if (run["name"] != CHECK or run["app"]["slug"] != APP or run["status"] != "completed"
            or run["conclusion"] not in {"success", "failure"}):
        raise SystemExit("Choose a completed AgentCore review from the installed reviewer.")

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
            "strict_required_status_checks_policy": False, "required_status_checks": []}}
        rules.append(checks)
    required = checks["parameters"]["required_status_checks"]
    required[:] = [check for check in required if check["context"] != CHECK]
    required.append({"context": CHECK, "integration_id": run["app"]["id"]})

    update = {key: ruleset[key] for key in ("target", "enforcement", "conditions", "bypass_actors", "rules")}
    update["name"] = "Require a PR and AgentCore review on main"
    saved = gh("--method", "PUT", path, data=update)
    print(f"Updated ruleset {saved['id']} to require {CHECK} from GitHub App {run['app']['id']}.")


if __name__ == "__main__":
    main()
