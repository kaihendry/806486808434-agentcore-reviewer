// AWS Price List, AmazonBedrockFoundationModels, eu-west-1 standard regional on-demand,
// 2026-12-01. SKUs KXRFUUKAHMJF832M (input) and 6SH2U2ZD32MFUSYV (output).
const modelRates = {
  'eu.anthropic.claude-sonnet-5-5': { input: 2.20, output: 11.00 },
};

function oneLine(text, limit) {
  const line = text.replace(/\s+/gu, ' ').trim();
  if (line.length <= limit) return line;
  const short = line.slice(0, limit - 1);
  return (short.replace(/\s+\S*$/u, '') || short) + '…';
}

function summaryText(summary) {
  // Emit one Markdown paragraph even if the model quotes PR-authored text.
  return oneLine(summary, 180).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_{}\[\]()#+.!|~$-]/gu, '\\$&').replaceAll('@', '@\u200b');
}

function flowDiagram(flow, decision) {
  const labels = Array.isArray(flow) ? flow.slice(0, 5).filter(label => typeof label === 'string')
    .map(label => oneLine(label.replace(/[^\p{L}\p{M}\p{N} ._/-]/gu, ' '), 44)).filter(Boolean) : [];
  const nodes = labels.length >= 2 ? labels : ['PR diff', 'Review', decision === 'approve' ? 'Approved' : 'Human review'];
  const chain = nodes.map((label, i) => 'N' + i + '["' + label + '"]').join(' --> ');
  return ['```mermaid', 'flowchart LR', '    ' + chain, '```'].join('\n');
}

function metering({ model, usage }) {
  if (model === null) return 'Model skipped · 0 tokens · $0.00 model cost';
  const id = typeof model === 'string' && /^[a-z0-9.:-]+$/.test(model) ? model : 'unknown';
  const { inputTokens, outputTokens, cacheReadInputTokens = 0, cacheWriteInputTokens = 0 } = usage || {};
  const counts = [inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return '`' + id + '` · usage and cost unavailable';
  const rates = modelRates[id];
  // This reviewer sends no cache points. Only price usage covered by the verified rates.
  const price = rates && cacheReadInputTokens === 0 && cacheWriteInputTokens === 0
    ? '$' + ((inputTokens * rates.input + outputTokens * rates.output) / 1e6).toFixed(5) + ' est. model cost'
    : 'cost unavailable';
  const tokens = inputTokens.toLocaleString('en-US') + ' in / ' + outputTokens.toLocaleString('en-US') + ' out';
  const cache = cacheReadInputTokens || cacheWriteInputTokens ? ' · cache ' + cacheReadInputTokens + ' read / ' + cacheWriteInputTokens + ' written' : '';
  return '`' + id + '` · ' + tokens + ' tokens' + cache + ' · ' + price;
}

// Recover the plain finding from a published hold so a re-run can weigh it. Holds without a model call have none.
export function heldFinding(body) {
  if (typeof body !== 'string' || /^Model skipped · /m.test(body)) return;
  return /^\*\*Approval withheld\.\*\* (.+)/.exec(body)?.[1].replace(/\\(.)/gu, '$1').replaceAll('​', '')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

export function reviewBody(review) {
  const title = review.decision === 'approve' ? 'Approved' : 'Approval withheld';
  return ['**' + title + '.** ' + summaryText(review.summary), flowDiagram(review.flow, review.decision),
    metering(review)].join('\n\n');
}
