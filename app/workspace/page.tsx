'use client'

import { TransitionLink as Link } from '@/components/crm/route-transition'
import { useMemo, useState } from 'react'
import useSWR from 'swr'
import { ArrowRight, Check, FileSpreadsheet, Flag, FolderKanban, LoaderCircle, Search, Send, UsersRound } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { workbookStatusLabel, workbookStatusTone } from '@/lib/crm/workbook-status'

type WorkbookRef = { id: string; name: string; status: string; is_prioritized: boolean; created_at: string; template_id: string }
type Assignment = { id: string; lead_id: string; assigned_to: string; role_code: string; status: 'assigned' | 'completed'; lead_records: { id: string; workbook_id: string; workbooks: WorkbookRef } }
type Person = { id: string; full_name: string; role_code: string }
type ListData = { userId: string; profile: Person; roles: Array<{ role_code: string; label: string }>; templates: Array<{ id: string; name: string }>; assignments: Assignment[] }
const supabase = createClient()

async function loadList(): Promise<ListData> {
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Sign in again to load your workbooks.')
  const [profileResult, rolesResult, templatesResult] = await Promise.all([
    supabase.from('profiles').select('id,full_name,role_code').eq('id', user.id).single(),
    supabase.from('role_definitions').select('role_code,label'),
    supabase.from('templates').select('id,name'),
  ])
  if (profileResult.error || !profileResult.data || rolesResult.error || templatesResult.error) {
    const err = profileResult.error || rolesResult.error || templatesResult.error
    throw new Error(err?.message || 'Your workbooks could not be loaded.')
  }

  // Page through assignments to avoid one huge nested request that can time out under RLS.
  const assignments: Assignment[] = []
  const workbookIds = new Set<string>()
  for (let from = 0; from < 50000; from += 1000) {
    const { data, error } = await supabase
      .from('lead_assignments')
      .select('id,lead_id,assigned_to,role_code,status,lead_records!inner(id,workbook_id)')
      .order('assigned_at', { ascending: false })
      .range(from, from + 999)
    if (error) throw new Error(error.message || 'Your workbooks could not be loaded.')
    const page = (data ?? []) as Array<{ id: string; lead_id: string; assigned_to: string; role_code: string; status: 'assigned' | 'completed'; lead_records: { id: string; workbook_id: string } | Array<{ id: string; workbook_id: string }> }>
    for (const row of page) {
      const lr = Array.isArray(row.lead_records) ? row.lead_records[0] : row.lead_records
      if (!lr?.workbook_id) continue
      workbookIds.add(lr.workbook_id)
      assignments.push({
        id: row.id,
        lead_id: row.lead_id,
        assigned_to: row.assigned_to,
        role_code: row.role_code,
        status: row.status,
        lead_records: { id: lr.id, workbook_id: lr.workbook_id, workbooks: { id: lr.workbook_id, name: '', status: 'active', is_prioritized: false, created_at: '', template_id: '' } },
      })
    }
    if (page.length < 1000) break
  }

  const workbookMap = new Map<string, WorkbookRef>()
  const ids = [...workbookIds]
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from('workbooks')
      .select('id,name,status,is_prioritized,created_at,template_id')
      .in('id', ids.slice(i, i + 200))
    if (error) throw new Error(error.message || 'Your workbooks could not be loaded.')
    for (const workbook of (data ?? []) as WorkbookRef[]) workbookMap.set(workbook.id, workbook)
  }

  const visibleAssignments = assignments.filter((assignment) => {
    const workbook = workbookMap.get(assignment.lead_records.workbook_id)
    if (!workbook) return false
    assignment.lead_records.workbooks = workbook
    return true
  })

  return {
    userId: user.id,
    profile: profileResult.data as Person,
    roles: rolesResult.data ?? [],
    templates: (templatesResult.data ?? []) as Array<{ id: string; name: string }>,
    assignments: visibleAssignments,
  }
}

type WorkbookGroup = { workbook: WorkbookRef; leadIds: Set<string>; myOpen: number; myCompleted: number; team: Set<string>; roles: Set<string> }

export default function WorkspacePage() {
  const { data, error, isLoading } = useSWR('team-workbook-list', loadList)
  const [search, setSearch] = useState('')
  const roleLabels = useMemo(() => new Map((data?.roles ?? []).map((role) => [role.role_code, role.label])), [data?.roles])
  const templateNames = useMemo(() => new Map((data?.templates ?? []).map((template) => [template.id, template.name])), [data?.templates])

  const workbookGroups = useMemo(() => {
    const map = new Map<string, WorkbookGroup>()
    for (const assignment of data?.assignments ?? []) {
      const workbook = assignment.lead_records?.workbooks
      if (!workbook?.id) continue
      let group = map.get(workbook.id)
      if (!group) {
        group = { workbook, leadIds: new Set(), myOpen: 0, myCompleted: 0, team: new Set(), roles: new Set() }
        map.set(workbook.id, group)
      }
      group.leadIds.add(assignment.lead_id)
      group.team.add(assignment.assigned_to)
      group.roles.add(assignment.role_code)
      if (assignment.assigned_to === data?.userId) {
        if (assignment.status === 'assigned') group.myOpen += 1
        else group.myCompleted += 1
      }
    }
    return [...map.values()].sort((a, b) =>
      Number(b.workbook.is_prioritized) - Number(a.workbook.is_prioritized)
      || Date.parse(b.workbook.created_at) - Date.parse(a.workbook.created_at)
      || a.workbook.name.localeCompare(b.workbook.name),
    )
  }, [data?.assignments, data?.userId])

  const visibleGroups = workbookGroups.filter((group) => `${group.workbook.name} ${templateNames.get(group.workbook.template_id) ?? ''}`.toLowerCase().includes(search.toLowerCase()))
  const totalLeads = workbookGroups.reduce((total, group) => total + group.leadIds.size, 0)
  const myOpen = workbookGroups.reduce((total, group) => total + group.myOpen, 0)
  const myCompleted = workbookGroups.reduce((total, group) => total + group.myCompleted, 0)

  if (isLoading) return <div className="empty-state"><LoaderCircle className="animate-spin" /></div>
  if (error || !data) return <div className="notice" data-tone="error" role="alert">{error?.message ?? 'Your workbooks could not be loaded.'}</div>

  return <>
    <div className="page-heading"><div><div className="kicker">Team workspace · {roleLabels.get(data.profile.role_code) ?? data.profile.role_code}</div><h1>My workbooks</h1><p>Open a workbook to see its leads, fill your columns, and submit completed work.</p></div></div>
    <section className="stat-grid stat-grid-compact"><article className="card stat-card"><div className="stat-top">Workbooks<span className="stat-icon"><FolderKanban /></span></div><div className="stat-value">{workbookGroups.length}</div><div className="form-hint">Assigned to you or your team</div></article><article className="card stat-card"><div className="stat-top">Visible leads<span className="stat-icon"><UsersRound /></span></div><div className="stat-value">{totalLeads}</div><div className="form-hint">Across all your workbooks</div></article><article className="card stat-card"><div className="stat-top">My open work<span className="stat-icon"><Send /></span></div><div className="stat-value">{myOpen}</div><div className="form-hint">Assigned directly to you</div></article><article className="card stat-card"><div className="stat-top">My completed<span className="stat-icon"><Check /></span></div><div className="stat-value">{myCompleted}</div><div className="form-hint">Submitted by you</div></article></section>
    <section className="card section-card" style={{ marginTop: 0 }}>
      <div className="toolbar-row"><div><h2 style={{ margin: 0 }}>Assigned workbooks</h2><span className="form-hint">Each workbook keeps its own columns, so templates never mix.</span></div><div style={{ position: 'relative' }}><Search size={15} style={{ position: 'absolute', left: 11, top: 10, color: '#8a8083' }} /><input className="toolbar-search" style={{ paddingLeft: 34 }} aria-label="Search workbooks" placeholder="Search workbooks" value={search} onChange={(event) => setSearch(event.target.value)} /></div></div>
      {!workbookGroups.length ? <div className="empty-state"><span className="empty-icon"><FileSpreadsheet /></span><h3>No workbooks assigned yet</h3><p>When you are assigned leads, or your role is in a workbook's reporting flow, it will appear here with an Open button.</p></div> : !visibleGroups.length ? <div className="empty-state"><h3>No matching workbooks</h3><p>Try a different search term.</p></div> : <div className="table-wrap"><table className="data-table"><thead><tr><th>Workbook</th><th>Status</th><th>Visible leads</th><th>My open</th><th>My completed</th><th>Team</th><th>Action</th></tr></thead><tbody>{visibleGroups.map((group) => <tr key={group.workbook.id} className={group.workbook.is_prioritized ? 'prioritized-row' : undefined}><td><strong style={{ display: 'block', minWidth: 180 }}>{group.workbook.name}</strong>{group.workbook.is_prioritized ? <span className="priority-badge"><Flag size={11} /> Priority</span> : null}<span className="form-hint">{templateNames.get(group.workbook.template_id) ?? 'Workbook template'}</span></td><td><span className="status-pill" data-tone={workbookStatusTone(group.workbook.status)}><span className="status-dot" />{workbookStatusLabel(group.workbook.status)}</span></td><td>{group.leadIds.size}</td><td>{group.myOpen}</td><td>{group.myCompleted}</td><td style={{ whiteSpace: 'normal', maxWidth: 220 }}>{[...group.roles].map((role) => roleLabels.get(role) ?? role).join(', ')}<span className="form-hint" style={{ display: 'block' }}>{group.team.size} {group.team.size === 1 ? 'person' : 'people'}</span></td><td><Link className="primary-button" href={`/workspace/${group.workbook.id}`}><ArrowRight /> Open</Link></td></tr>)}</tbody></table></div>}
    </section>
    <div className="notice"><Check /> Work you update is visible to the reporting levels above you in each workbook's flow. Uploaded source data stays read-only.</div>
  </>
}
