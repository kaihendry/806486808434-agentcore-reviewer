# AgentCore PR reviewer

The runtime receives a complete text diff and returns an approval decision and a short explanation. It calls Amazon Nova 2 Lite through Bedrock. The webhook worker fetches the diff, checks the PR revision, and publishes the review using a repository-scoped GitHub App installation token.
