// =============================================================================
// THE TEAM — the nine agents (Charlotte joined 21 Dec 2026) and their names (Shailen, 16 Dec 2026).
// Names are for the team's own screens only; customers see Migrizo / Shailen.
// =============================================================================
export type AgentId = 'oliver' | 'riya' | 'james' | 'george' | 'harriet' | 'emily' | 'arthur' | 'lucy' | 'charlotte';
export const AGENTS: { id: AgentId; name: string; role: string; does: string }[] = [
  { id: 'oliver', name: 'Oliver', role: 'Revenue manager', does: 'Reads every lead (form, CV, chat, comments, calls), finds the revenue and hands each one to the right teammate.' },
  { id: 'riya', name: 'Riya', role: 'Voice caller', does: 'Phones leads on Indian numbers and books calls with Shailen.' },
  { id: 'james', name: 'James', role: 'WhatsApp closer', does: 'Replies on WhatsApp, gives the verdict and books calls.' },
  { id: 'george', name: 'George', role: 'Show-up and after-call', does: 'Rescues missed calls and follows up after held calls.' },
  { id: 'harriet', name: 'Harriet', role: 'Qualifier', does: 'Gets the profile with 3 quick questions when there is no CV.' },
  { id: 'emily', name: 'Emily', role: 'Nurture', does: 'Wakes up quiet eligible leads with a short personal message, keeps them warm every 14 days, and emails people WhatsApp is blocking us from reaching.' },
  { id: 'arthur', name: 'Arthur', role: 'Coach · team lead', does: 'Reviews the results every evening and sets the priorities.' },
  { id: 'lucy', name: 'Lucy', role: 'Australia leads', does: 'First message and follow-ups for Australian PR leads.' },
  { id: 'charlotte', name: 'Charlotte', role: 'Call screener', does: 'Checks every self-booked call: asks for LinkedIn first, cancels calls with no profile or no fit.' },
];
export const AGENT_NAME: Record<AgentId, string> = Object.fromEntries(AGENTS.map((a) => [a.id, a.name])) as Record<AgentId, string>;
/** Who does each kind of step Oliver decides. */
export const ASSIGNEE: Record<string, AgentId | 'shailen' | null> = {
  ai_call: 'riya', reply_now: 'james', chase: 'james', qualify: 'harriet', nurture: 'emily', send_template: 'oliver', team: 'shailen', wait: null, stop: null,
};
