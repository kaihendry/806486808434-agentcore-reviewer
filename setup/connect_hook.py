"""Connect the target repo to the deployed receiver. Secret values only travel through pipes."""
import json
import subprocess

REPO = "repos/kaihendry/example"
STACK = "AgentCore-ExampleReviewer-default"


def aws(*args):
    return subprocess.check_output(["aws", "--region", "eu-west-1", *args])


def gh(*args, data=None):
    cmd = ["gh", "api", *args]
    if data is not None:
        cmd.extend(["--input", "-"])
    return json.loads(subprocess.check_output(cmd, input=json.dumps(data).encode() if data else None))


if __name__ == "__main__":
    if json.loads(aws("sts", "get-caller-identity"))["Account"] != "806486808434":
        raise SystemExit("Select AWS account 806486808434.")
    stacks = json.loads(aws("cloudformation", "describe-stacks", "--stack-name", STACK))["Stacks"]
    outputs = {out["OutputKey"]: out["OutputValue"] for out in stacks[0]["Outputs"]}
    secret = json.loads(aws("secretsmanager", "get-secret-value", "--secret-id",
                            outputs["WebhookSecretArn"]))["SecretString"]
    config = {"url": outputs["WebhookUrl"], "content_type": "json", "secret": secret, "insecure_ssl": "0"}
    hook = next((hook for hook in gh(REPO + "/hooks") if hook["config"]["url"] == config["url"]), None)
    if hook:
        path = REPO + "/hooks/" + str(hook["id"])
        result = gh("--method", "PATCH", path, data={"active": True, "events": ["pull_request"], "config": config})
    else:
        result = gh("--method", "POST", REPO + "/hooks", data={
            "name": "web", "active": True, "events": ["pull_request"], "config": config})
    print("Connected repository webhook", result["id"], "to", config["url"])
