-- =============================================================================
-- 122 — AUSTRALIA LEADS in the WhatsApp app (run in the CRM Supabase project)
-- -----------------------------------------------------------------------------
-- Owner's instruction, 14 Dec 2026: Australia campaign leads (tagged
-- 'australia' by CRM migration 135) must not get the GTV WhatsApp messages,
-- and the assistant chats with them about Australian PR instead.
--
-- The code does the stopping and the Australia script. This file only:
--   1. Adds the "AUS T1" rule (first message for Australia instant-form leads
--      who never write to us). It is OFF and has no template yet: once the
--      team's Australia template is approved, set its name below and switch
--      it on in Automation.
--   2. Undoes the GTV "not eligible" verdict the assistant gave three Australia
--      leads on 12–14 Dec (it moved them to Junk). They go back to Cold with
--      no eligibility, so the team and the assistant can work them for
--      Australia. Only those three; leads a person moved are not touched.
-- Safe to run twice.
-- =============================================================================

begin;

-- 1. The AUS T1 rule, copied from the GTV T1's timing. Off, no template.
insert into public.relay_automations
  (workspace_id, key, enabled, template_name, quick_reply_shortcut, template_language,
   delay_minutes, delay_seconds, daily_cap, quiet_start_hour, quiet_end_hour, activated_at)
select workspace_id, 'new_lead_first_aus', false, null, null, template_language,
       delay_minutes, delay_seconds, daily_cap, quiet_start_hour, quiet_end_hour, now()
  from public.relay_automations
 where key = 'new_lead_first'
on conflict (workspace_id, key) do nothing;

-- 2. Undo the assistant's GTV verdict on the three Australia leads.
with fixed as (
  update public.leads
     set stage = 'cold', eligibility = null, eligibility_source = null,
         eligibility_at = null, eligibility_by = null
   where id in ('311daab4-c260-44e0-b15e-c6ba8e1e3daf',   -- Jyoti A Khanna
                '04966130-77b3-4c00-a846-d1a58eae5b94',   -- Abhimanyu Singh Chauhan
                '1f24eefa-b4db-4392-b7ff-afec560e931f')   -- Sunil desai
     and 'australia' = any(coalesce(tags, '{}'))
     and stage = 'junk'
     and eligibility_source = 'whatsapp'
  returning id, workspace_id
)
insert into public.activity (workspace_id, user_id, lead_id, action, meta)
select workspace_id, null, id, 'moved_stage',
       jsonb_build_object('from', 'junk', 'to', 'cold',
                          'why', 'Australia lead: the GTV verdict did not apply (undone 14 Dec)')
  from fixed;

commit;

-- Check: the rule exists (off), and the three leads are Cold.
select key, enabled, template_name from public.relay_automations where key = 'new_lead_first_aus';
select full_name, stage, eligibility from public.leads
 where id in ('311daab4-c260-44e0-b15e-c6ba8e1e3daf', '04966130-77b3-4c00-a846-d1a58eae5b94', '1f24eefa-b4db-4392-b7ff-afec560e931f');
