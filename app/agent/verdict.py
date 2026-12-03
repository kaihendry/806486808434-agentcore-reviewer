"""Turn a Bedrock Converse result into a review verdict, or an error the worker retries."""
import json
import re

FENCE = re.compile(r"^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$")


def read_verdict(result):
    """Only a complete, well-formed reply is a verdict. Unusable output is an error, never a hold."""
    stop = result.get("stopReason")
    if stop != "end_turn":
        return {"error": f"stop reason {stop}"}
    content = result.get("output", {}).get("message", {}).get("content", [])
    raw = FENCE.sub("", "".join(part.get("text", "") for part in content).strip())
    try:
        review = json.loads(raw)
    except ValueError:
        return {"error": "malformed JSON"}
    if not isinstance(review, dict):
        return {"error": "invalid verdict schema"}
    decision, summary, flow = review.get("decision"), review.get("summary"), review.get("flow")
    if decision not in ("approve", "hold") or not isinstance(summary, str) or not 0 < len(summary.strip()) <= 2000:
        return {"error": "invalid verdict schema"}
    # The flow only shapes the diagram: webhook/review-format.mjs flowDiagram draws it or a generic fallback.
    return {"decision": decision, "summary": summary.strip(), "flow": flow if isinstance(flow, list) else None}
