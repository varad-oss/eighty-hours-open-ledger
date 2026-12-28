// A scripted model that answers each agent of the published networks, told apart by the words of its own published
// instructions. It decides only which tool to call next; the runtime, the consent cards, the site actions and the
// servers are all real. No real model is used.

const AGENTS = Object.freeze({
  navigator: /You are the assistant on the /,
  evidence_finder: /find where a member can get evidence/,
  rules_explainer: /explain a verification/,
  notice_reader: /explain a notice/,
  volunteer_desk: /a food pantry where neighbours|a community kitchen that serves/,
  hours_clerk: /explain how volunteer hours are confirmed/,
});

/** @param {any} body - A model request. @returns {string} Which published agent it is for, or "unknown". */
export function agentOf(body) {
  const system = String(body.messages.find((m) => m.role === "system")?.content ?? "");
  return Object.entries(AGENTS).find(([, pattern]) => pattern.test(system))?.[0] ?? "unknown";
}

/** @param {any} body - A model request. @returns {string[]} The tools it offers. */
export const toolsOf = (body) => (body.tools ?? []).map((t) => t.function.name);

/**
 * Each agent works down its list: one tool call per reply, then its answer. A step naming a tool the agent is not
 * offered is skipped, so a script cannot call what the network does not give it.
 *
 * @param {Record<string, { calls?: Array<{ name: string, arguments?: Record<string, unknown> }>, answer: string }>} plan - By agent.
 * @returns {{ decide: (body: any) => { content?: string, tool?: { name: string, arguments: Record<string, unknown> } }, turns: Array<{ agent: string, offered: string[], results: string[], said: any }> }} The script and what it saw.
 */
export function script(plan) {
  /** @type {Array<{ agent: string, offered: string[], results: string[], said: any }>} */
  const turns = [];
  return {
    turns,
    decide(body) {
      const agent = agentOf(body);
      const offered = toolsOf(body);
      const last = body.messages.findLastIndex((m) => m.role === "user");
      const results = body.messages.slice(last + 1).filter((m) => m.role === "tool").map((m) => String(m.content));
      const step = (plan[agent]?.calls ?? []).filter((c) => offered.includes(c.name))[results.length];
      const said = step ? { tool: { name: step.name, arguments: step.arguments ?? { request: "What can you tell this member?" } } } : { content: plan[agent]?.answer ?? "No script for this agent." };
      turns.push({ agent, offered, results, said });
      return said;
    },
  };
}
