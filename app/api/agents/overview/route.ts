// =============================================================================
// AGENTS — what the Planner page shows and changes for the Show-up &
// After-call, Nurture and Coach agents (phase 2, 16 Dec 2026).
// GET                                   switches, today's numbers, to-dos, activity, latest Coach report
// POST { action:'switch', key, enabled } turn an agent on/off (admin) — first switch-on stamps activated_at
// POST { action:'done', meetingId, what } tick off a to-do
// =============================================================================
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { aiCaller } from '@/lib/ai/auth';
import { COST_SOURCES, loadCosts } from '@/lib/ai/cost';
import { AGENT_RULE_KEYS, istDay, loadAgents, saveAgents, loadRules, sentToday, type AgentRuleKey } from '@/lib/agents/common';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const who = await aiCaller();
  if ('error' in who) return who.error;
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });
  try {
    const now = Date.now();
    const [store, rules] = await Promise.all([loadAgents(admin, who.ws), loadRules(admin, who.ws)]);
    const costs = await loadCosts(admin, who.ws).then((all) => {
      const d = istDay(now);
      const of = (day: string) => COST_SOURCES.reduce((n, s) => n + (all[s][day] || 0), 0);
      const days = [...new Set(COST_SOURCES.flatMap((s) => Object.keys(all[s])))].filter((x) => x !== d).sort().reverse().slice(0, 6);
      return { today: { assistant: all.assistant[d] || 0, agents: all.agents[d] || 0, oliver: all.oliver[d] || 0, total: of(d) }, days: days.map((day) => ({ day, total: of(day) })) };
    }).catch(() => null);
    const today = await Promise.all(AGENT_RULE_KEYS.map(async (k) => [k, await sentToday(admin, who.ws, k, now)] as const));
    return NextResponse.json({
      ok: true, isAdmin: who.isAdmin,
      rules: AGENT_RULE_KEYS.map((k) => ({ key: k, exists: rules.has(k), enabled: !!rules.get(k)?.enabled, cap: rules.get(k)?.cap ?? 30, today: Object.fromEntries(today)[k] || 0 })),
      todo: store.todo.slice().reverse(),
      activity: store.activity.slice(-60).reverse(),
      nurture: store.nurture ? { day: store.nurture.day, built: store.nurture.built, sent: store.nurture.sent, left: store.nurture.queue.length, sample: (store.nurture.picked || []).slice(0, 12) } : null,
      coach: store.coach[store.coach.length - 1] || null,
      coachDays: store.coach.map((c) => c.day).reverse(),
      notesRead: Object.keys(store.notes).length,
      usage: store.usage || null,
      costs,
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : 'Could not load the agents.' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const who = await aiCaller();
  if ('error' in who) return who.error;
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });
  let body: { action?: string; key?: string; enabled?: boolean; meetingId?: string; what?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'Bad request.' }, { status: 400 }); }

  if (body.action === 'done') {
    const store = await loadAgents(admin, who.ws);
    store.todo = store.todo.filter((t) => !(t.meetingId === body.meetingId && t.what === body.what));
    await saveAgents(admin, who.ws, store);
    return NextResponse.json({ ok: true });
  }
  if (body.action === 'switch') {
    if (!who.isAdmin) return NextResponse.json({ ok: false, error: 'Only an admin can switch agents on or off.' }, { status: 403 });
    if (!AGENT_RULE_KEYS.includes(body.key as AgentRuleKey) || typeof body.enabled !== 'boolean') return NextResponse.json({ ok: false, error: 'Unknown agent.' }, { status: 400 });
    const { data: cur } = await admin.from('relay_automations').select('id, activated_at').eq('workspace_id', who.ws).eq('key', body.key!).maybeSingle();
    if (!cur) return NextResponse.json({ ok: false, error: 'That agent is not set up for this workspace.' }, { status: 404 });
    const now = new Date().toISOString();
    const { error } = await admin.from('relay_automations')
      .update({ enabled: body.enabled, updated_at: now, ...(body.enabled && !(cur as { activated_at: string | null }).activated_at ? { activated_at: now } : {}) })
      .eq('id', (cur as { id: string }).id);
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
}
