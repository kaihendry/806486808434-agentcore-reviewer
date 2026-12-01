"""Register the private reviewer app. Use the agentcore AWS profile to run this locally."""
import html
import json
import os
import secrets
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, quote, urlsplit
from urllib.request import Request, urlopen

REPO = "kaihendry/example"
APP_NAME = "kaihendry-example-reviewer"
SECRET = "example-reviewer/github-app"
LOCAL = "http://127.0.0.1:48731"
STATE = os.environ.get("EXAMPLE_REGISTRATION_STATE") or secrets.token_urlsafe(32)


def aws(*args, **kwargs):
    return subprocess.run(
        ["aws", "--region", "eu-west-1", *args], check=True, capture_output=True, **kwargs
    ).stdout


class Registration(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # The callback URL contains a single-use credential.

    def page(self, status, body):
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self):
        if self.headers.get("Host") != urlsplit(LOCAL).netloc:
            return self.page(400, "Unexpected host.")
        url = urlsplit(self.path)
        if url.path == "/":
            manifest = {
                "name": APP_NAME, "url": "https://github.com/" + REPO, "public": False,
                "description": "Review pull requests in kaihendry/example using AWS AgentCore.",
                "redirect_url": LOCAL + "/callback", "request_oauth_on_install": False,
                "default_permissions": {"checks": "write", "pull_requests": "write", "contents": "write"},
                "hook_attributes": {"url": self.webhook_url, "active": True},
                "default_events": ["pull_request", "pull_request_review", "check_run", "check_suite"],
            }
            return self.page(200, '<form method="post" action="https://github.com/settings/apps/new?state='
                + STATE + '"><input type="hidden" name="manifest" value="'
                + html.escape(json.dumps(manifest), quote=True)
                + '"><button>Register the example PR reviewer on GitHub</button></form>')
        query = parse_qs(url.query)
        if url.path != "/callback" or query.get("state") != [STATE] or not query.get("code"):
            return self.page(400, "Invalid registration callback.")
        code = query["code"][0]
        if not code or len(code) > 256 or code in {".", ".."}:
            return self.page(400, "Invalid registration code.")
        req = Request("https://api.github.com/app-manifests/" + quote(code, safe="") + "/conversions", method="POST",
                      headers={"Accept": "application/vnd.github+json", "User-Agent": APP_NAME})
        with urlopen(req, timeout=20) as response:
            app = json.load(response)
        if app["owner"]["login"] != "kaihendry":
            return self.page(403, "The app must belong to kaihendry.")
        data = json.dumps({k: app[k] for k in ("id", "pem", "slug")}).encode()
        aws("secretsmanager", "put-secret-value", "--secret-id", SECRET,
            "--secret-string", "file:///dev/stdin", input=data)
        install_url = app["html_url"] + "/installations/new"
        print("Registered app and saved its key in AWS Secrets Manager.", flush=True)
        self.send_response(303)
        self.send_header("Location", install_url)
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        threading.Thread(target=self.server.shutdown, daemon=True).start()


if __name__ == "__main__":
    account = json.loads(aws("sts", "get-caller-identity"))["Account"]
    if account != "806486808434":
        raise SystemExit("Select AWS account 806486808434.")
    try:
        metadata = json.loads(aws("secretsmanager", "describe-secret", "--secret-id", SECRET))
        if metadata.get("VersionIdsToStages"):
            raise SystemExit("The reviewer key is already registered in AWS.")
    except subprocess.CalledProcessError as exc:
        if b"ResourceNotFoundException" not in exc.stderr:
            raise
        aws("secretsmanager", "create-secret", "--name", SECRET)
    stack = json.loads(aws("cloudformation", "describe-stacks", "--stack-name", "AgentCore-ExampleReviewer-default"))["Stacks"][0]
    Registration.webhook_url = next(out["OutputValue"] for out in stack["Outputs"] if out["OutputKey"] == "WebhookUrl")
    print(f"Register the app at {LOCAL}/ and select only kaihendry/example when installing.", flush=True)
    HTTPServer(("127.0.0.1", 48731), Registration).serve_forever()
