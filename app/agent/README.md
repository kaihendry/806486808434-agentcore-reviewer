# AgentCore PR reviewer

The runtime receives a complete text diff and returns an approval decision and a short explanation. It calls Claude Sonnet 5.5 using the Bedrock EU inference profile `eu.anthropic.claude-sonnet-5-5`. The webhook worker fetches the diff, checks the PR revision, and publishes the review using a repository-scoped GitHub App installation token.
