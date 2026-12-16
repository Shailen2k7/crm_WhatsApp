// =============================================================================
// PLANNER — what the Planner page reads and changes.
// -----------------------------------------------------------------------------
// GET  ?action=<a>           the planner's latest decision per lead (shadow mode),
//                            what actually happened since, and the Qualifier.
// POST { action: 'qualifier', enabled }   switch the Qualifier on or off (admin).
// =============================================================================
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { aiCaller } from '@/lib/ai/auth';
import { QUALIFY_TEMPLATES } from '@/lib/ai/brain';
import { loadIndex } from '@/lib/ai/store';
import { PLAN_ACTIONS, loadPlanner, loadDecisions, entriesOf, type PlanDecision } from '@/lib/planner/planner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const QUALIFIER_KEY = 'qualifier';
const PRIORITY = { high: 0, medium: 1, low: 2 } as const;

export async function GET(req: NextRequest) {
  const who = await aiCaller();
  if ('error' in who) return who.error;
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });
  try {
    const store = await loadPlanner(admin, who.ws);
    const all = entriesOf(store);
    const counts: Record<string, number> = Object.fromEntries(PLAN_ACTIONS.map((a) => [a, 0]));
    const byPriority = { high: 0, medium: 0, low: 0 };
    let sameAsRules = 0;
    for (const d of all) {
      counts[d.action] = (counts[d.action] || 0) + 1;
      byPriority[d.priority] += 1;
      if (d.ruled) sameAsRules += 1;
    }

    // The index picks which 150 to show; only those decisions are read in full.
    const filter = req.nextUrl.searchParams.get('action');
    const pick = all.filter((d) => !filter || filter === 'all' || d.action === filter || (filter === 'high' && d.priority === 'high'))
      .sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority] || b.atMs - a.atMs).slice(0, 150);
    const full = await loadDecisions(admin, who.ws, pick.map((d) => d.leadId));
    const list = pick.map((d) => full.get(d.leadId)).filter(Boolean) as PlanDecision[];

    // What actually happened in each chat after the planner decided.
    const since = new Map<string, string[]>();
    if (list.length) {
      const oldest = list.reduce((m, d) => (d.at < m ? d.at : m), list[0].at);
      const ids = [...new Set(list.map((d) => d.convId))];
      for (let i = 0; i < ids.length; i += 100) {
        const { data } = await admin.from('relay_messages')
          .select('conversation_id, direction, template_name, sent_by, template_values, created_at')
          .in('conversation_id', ids.slice(i, i + 100)).eq('is_internal', false).gte('created_at', oldest).neq('status', 'failed').limit(2000);
        for (const m of (data || []) as { conversation_id: string; direction: string; template_name: string | null; sent_by: string | null; template_values: { ai?: boolean } | null; created_at: string }[]) {
          const arr = since.get(m.conversation_id) || [];
          arr.push(`${m.created_at}|${m.direction === 'in' ? 'they replied' : m.template_name ? m.template_name : m.template_values?.ai ? 'assistant' : m.sent_by ? 'team' : 'auto'}`);
          since.set(m.conversation_id, arr);
        }
      }
    }
    const decisions = list.map((d: PlanDecision) => ({
      ...d,
      openKey: d.leadId,
      since: [...new Set((since.get(d.convId) || []).filter((x) => x.split('|')[0] >= d.at).map((x) => x.split('|')[1]))],
    }));

    // The Qualifier.
    const [ruleRes, tplRes, askedRes, idx] = await Promise.all([
      admin.from('relay_automations').select('enabled, template_name, daily_cap, activated_at').eq('workspace_id', who.ws).eq('key', QUALIFIER_KEY).maybeSingle(),
      admin.from('relay_templates').select('name').eq('workspace_id', who.ws).in('name', QUALIFY_TEMPLATES),
      admin.from('relay_automation_sent').select('id', { count: 'exact', head: true }).eq('workspace_id', who.ws).eq('automation_key', QUALIFIER_KEY).eq('ok', true),
      loadIndex(admin, who.ws),
    ]);
    const rule = ruleRes.data as { enabled: boolean; template_name: string | null; daily_cap: number | null; activated_at: string | null } | null;
    const template = rule?.template_name || QUALIFY_TEMPLATES[0];
    const qualifier = {
      exists: !!rule, enabled: !!rule?.enabled, template, cap: Number(rule?.daily_cap) || 40,
      templateReady: ((tplRes.data || []) as { name: string }[]).some((t) => t.name === template),
      today: idx.qualify ? { day: idx.qualify.day, built: idx.qualify.built, sent: idx.qualify.sent, left: idx.qualify.queue.length } : null,
      totalAsked: askedRes.count || 0,
    };

    return NextResponse.json({
      ok: true, isAdmin: who.isAdmin,
      total: all.length, counts, byPriority, sameAsRules,
      lastRun: store.runs[store.runs.length - 1] || null, runs: store.runs.slice(-8).reverse(),
      usage: store.usage || null,
      decisions, qualifier,
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : 'Could not load the planner.' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const who = await aiCaller();
  if ('error' in who) return who.error;
  if (!who.isAdmin) return NextResponse.json({ ok: false, error: 'Only an admin can change this.' }, { status: 403 });
  const admin = createAdminClient();
  if (!admin) return NextResponse.json({ ok: false, error: 'Server is not configured.' }, { status: 500 });
  let body: { action?: string; enabled?: boolean };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'Bad request.' }, { status: 400 }); }
  if (body.action !== 'qualifier' || typeof body.enabled !== 'boolean') return NextResponse.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
  const { data: existing } = await admin.from('relay_automations').select('id').eq('workspace_id', who.ws).eq('key', QUALIFIER_KEY).maybeSingle();
  const now = new Date().toISOString();
  const res = existing
    ? await admin.from('relay_automations').update({ enabled: body.enabled, ...(body.enabled ? { activated_at: now } : {}), updated_at: now }).eq('id', (existing as { id: string }).id)
    : await admin.from('relay_automations').insert({ workspace_id: who.ws, key: QUALIFIER_KEY, enabled: body.enabled, template_name: QUALIFY_TEMPLATES[0], template_language: 'en', daily_cap: 40, delay_seconds: 0, activated_at: now });
  if (res.error) return NextResponse.json({ ok: false, error: res.error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
