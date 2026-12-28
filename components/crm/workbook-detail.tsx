'use client'

import { TransitionLink as Link } from '@/components/crm/route-transition'
import { FormEvent, MouseEvent as ReactMouseEvent, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { createPortal } from 'react-dom'
import useSWR from 'swr'
import * as XLSX from 'xlsx'
import { ArrowLeft, Bell, Check, ChevronDown, Download, Flag, GitBranch, LoaderCircle, Mail, Save, Send, Trash2, UserRoundPlus } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { ReportingFlowEditor } from '@/components/crm/reporting-flow-editor'
import { WorksheetGrid } from '@/components/crm/worksheet-grid'
import type { MergeRange } from '@/lib/crm/excel-sheet'
import { WORKBOOK_STATUSES, workbookStatusLabel, workbookStatusTone } from '@/lib/crm/workbook-status'

type Workbook = { id: string; name: string; status: string; is_prioritized: boolean; header_rows: number; data_start_row: number; sheet_cells: string[][]; sheet_merges: MergeRange[]; column_count: number; category_id: string; template_id: string | null; created_at: string; categories: { name: string } | null; templates: { name: string } | null }
type Lead = { id: string; workbook_id: string; row_number: number; source_values: Record<string, string | number | boolean | null> }
type Field = { id: string; field_key: string; label: string; field_kind: 'source' | 'user'; header_path: string[]; column_index: number | null; owner_role_code: string | null; owner_profile_id: string | null; input_type: string; options: string[]; is_required: boolean; sort_order: number }
type Person = { id: string; full_name: string; email: string; role_code: string; is_active: boolean }
type Assignment = { id: string; lead_id: string; assigned_to: string; role_code: string; status: string; assigned_at: string; completed_at: string | null; assignment_field_values: Array<{ field_id: string; value: unknown; updated_at: string }> }
type Step = { role_code: string; step_order: number }
type DetailData = { workbook: Workbook; leads: Lead[]; fields: Field[]; people: Person[]; assignments: Assignment[]; roles: Array<{ role_code: string; label: string }>; steps: Step[] }
const supabase = createClient()

async function loadFields(workbookId: string, templateId: string | null) {
  const filters = [`workbook_id.eq.${workbookId}`, 'and(workbook_id.is.null,template_id.is.null)']
  if (templateId) filters.push(`and(workbook_id.is.null,template_id.eq.${templateId})`)
  const orFilter = filters.join(',')
  const full = await supabase.from('template_fields').select('id,field_key,label,field_kind,header_path,column_index,owner_role_code,owner_profile_id,input_type,options,is_required,sort_order,workbook_id,template_id').or(orFilter).order('sort_order')
  if (!full.error) return full
  return supabase.from('template_fields').select('id,field_key,label,field_kind,header_path,column_index,owner_role_code,owner_profile_id,input_type,options,is_required,sort_order,workbook_id,template_id').or(orFilter).order('sort_order')
}

const QUERY_CHUNK = 200

async function loadAllLeads(workbookId: string): Promise<Lead[]> {
  const rows: Lead[] = []
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await supabase.from('lead_records').select('id,workbook_id,row_number,source_values').eq('workbook_id', workbookId).order('row_number').range(from, from + 999)
    if (error) throw new Error(error.message || 'Workbook details could not be loaded.')
    const page = (data ?? []) as Lead[]
    rows.push(...page)
    if (page.length < 1000) break
  }
  return rows
}

async function loadAssignmentsForLeads(leadIds: string[]): Promise<Assignment[]> {
  const rows: Assignment[] = []
  for (let i = 0; i < leadIds.length; i += QUERY_CHUNK) {
    const chunk = leadIds.slice(i, i + QUERY_CHUNK)
    const { data, error } = await supabase.from('lead_assignments').select('id,lead_id,assigned_to,role_code,status,assigned_at,completed_at,assignment_field_values(field_id,value,updated_at)').in('lead_id', chunk).order('assigned_at', { ascending: false })
    if (error) throw new Error(error.message || 'Assignment details could not be loaded.')
    rows.push(...((data ?? []) as unknown as Assignment[]))
  }
  return rows
}

async function loadWorkbook(id: string): Promise<DetailData> {
  const { data: workbook, error: workbookError } = await supabase.from('workbooks').select('id,name,status,is_prioritized,header_rows,data_start_row,sheet_cells,sheet_merges,column_count,category_id,template_id,created_at,categories(name),templates(name)').eq('id', id).maybeSingle()
  if (workbookError || !workbook) throw new Error('Workbook could not be loaded.')
  const [leads, fieldResult, peopleResult, roleResult, stepResult] = await Promise.all([
    loadAllLeads(id),
    loadFields(id, workbook.template_id ?? null),
    supabase.from('profiles').select('id,full_name,email,role_code,is_active').order('full_name'),
    supabase.from('role_definitions').select('role_code,label'),
    supabase.from('workbook_reporting_steps').select('role_code,step_order').eq('workbook_id', id).order('step_order'),
  ])
  if (fieldResult.error || peopleResult.error || roleResult.error) throw new Error('Workbook details could not be loaded.')
  const assignments = leads.length ? await loadAssignmentsForLeads(leads.map((lead) => lead.id)) : []
  return { workbook: workbook as unknown as Workbook, leads, fields: (fieldResult.data ?? []) as Field[], people: (peopleResult.data ?? []) as Person[], assignments, roles: roleResult.data ?? [], steps: stepResult.error ? [] : (stepResult.data ?? []) as Step[] }
}

export function WorkbookDetail({ workbookId }: { workbookId: string }) {
  const router = useRouter()
  const { data, error, isLoading, mutate } = useSWR(['workbook-detail', workbookId], () => loadWorkbook(workbookId))
  const [selectedLeadIds, setSelectedLeadIds] = useState<string[]>([])
  const [assigneeIds, setAssigneeIds] = useState<string[]>([])
  const [editName, setEditName] = useState('')
  const [editStatus, setEditStatus] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [userDrafts, setUserDrafts] = useState<Record<string, string>>({})
  const [flowRoleCodes, setFlowRoleCodes] = useState<string[]>([])
  const [pending, setPending] = useState(false)
  const [notifyPending, setNotifyPending] = useState(false)
  const [notice, setNotice] = useState('')
  const [formError, setFormError] = useState('')
  const [rowFrom, setRowFrom] = useState('')
  const [rowTo, setRowTo] = useState('')
  const [openAssigneeLead, setOpenAssigneeLead] = useState<string | null>(null)
  const [assigneeMenu, setAssigneeMenu] = useState<{ top: number; left: number; above: boolean } | null>(null)
  const workbook = data?.workbook
  const sourceFields = useMemo(() => data?.fields.filter((field) => field.field_kind === 'source') ?? [], [data?.fields])
  const roleLabels = new Map((data?.roles ?? []).map((role) => [role.role_code, role.label]))
  const personById = useMemo(() => new Map((data?.people ?? []).map((person) => [person.id, person])), [data?.people])
  const flowSteps = useMemo(() => [...(data?.steps ?? [])].sort((a, b) => a.step_order - b.step_order), [data?.steps])
  const flowStepByRole = useMemo(() => new Map(flowSteps.map((step) => [step.role_code, step.step_order])), [flowSteps])
  const flowRoleSet = useMemo(() => new Set(flowSteps.map((step) => step.role_code)), [flowSteps])
  const assignedProfileIds = useMemo(() => new Set((data?.assignments ?? []).map((assignment) => assignment.assigned_to)), [data?.assignments])
  const assignedRoleCodes = useMemo(() => new Set((data?.assignments ?? []).map((assignment) => assignment.role_code)), [data?.assignments])
  // User columns are global: one column per person, shared by every template.
  // A workbook must only show the columns of people who take part in it, so a
  // person's column is included when their role is in this workbook's flow or
  // when they already hold an assignment here. Columns owned by a role follow
  // the same rule. This keeps unrelated people's columns out of the table and
  // out of the Excel export.
  const userFields = useMemo(() => (data?.fields ?? []).filter((field) => {
    if (field.field_kind !== 'user') return false
    if (field.owner_profile_id) {
      if (assignedProfileIds.has(field.owner_profile_id)) return true
      const ownerRole = personById.get(field.owner_profile_id)?.role_code
      return Boolean(ownerRole && flowRoleSet.has(ownerRole))
    }
    return Boolean(field.owner_role_code && (flowRoleSet.has(field.owner_role_code) || assignedRoleCodes.has(field.owner_role_code)))
  }), [data?.fields, assignedProfileIds, assignedRoleCodes, flowRoleSet, personById])
  function levelLabelFor(roleCode: string) {
    const step = flowStepByRole.get(roleCode)
    return step ? `Level ${step}` : 'Not in flow'
  }
  const assignablePeople = useMemo(() => {
    return (data?.people ?? [])
      .filter((person) => person.is_active && person.role_code !== 'head_office')
      .sort((a, b) => {
        const aIndex = flowStepByRole.get(a.role_code) ?? 999
        const bIndex = flowStepByRole.get(b.role_code) ?? 999
        return aIndex - bIndex || a.full_name.localeCompare(b.full_name)
      })
  }, [data?.people, flowStepByRole])
  // The assignee list is a small popover so a row stays one line tall. Close it
  // on outside click, Escape, or any scroll/resize that would leave it floating.
  useEffect(() => {
    if (!openAssigneeLead) return
    const close = () => setOpenAssigneeLead(null)
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement
      if (target.closest('[data-assignee-menu]') || target.closest('[data-assignee-trigger]')) return
      close()
    }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [openAssigneeLead])

  function toggleAssigneeMenu(leadId: string, event: ReactMouseEvent<HTMLButtonElement>) {
    if (openAssigneeLead === leadId) { setOpenAssigneeLead(null); return }
    const rect = event.currentTarget.getBoundingClientRect()
    const width = 286
    const left = Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8))
    const above = rect.bottom + 300 > window.innerHeight && rect.top > 300
    setAssigneeMenu({ top: above ? rect.top - 6 : rect.bottom + 6, left, above })
    setOpenAssigneeLead(leadId)
  }

  function ownerLabelFor(field: Field) {
    if (field.owner_profile_id) return personById.get(field.owner_profile_id)?.full_name ?? 'Team member'
    return roleLabels.get(field.owner_role_code ?? '') ?? field.owner_role_code ?? 'Team'
  }
  const assignmentsByLead = useMemo(() => {
    const groups = new Map<string, Assignment[]>()
    for (const assignment of data?.assignments ?? []) groups.set(assignment.lead_id, [...(groups.get(assignment.lead_id) ?? []), assignment])
    return groups
  }, [data?.assignments])

  const savedFlowKey = useMemo(() => [...(data?.steps ?? [])]
    .sort((a, b) => a.step_order - b.step_order)
    .map((step) => step.role_code)
    .join('|'), [data?.steps])

  useEffect(() => {
    setFlowRoleCodes(savedFlowKey ? savedFlowKey.split('|') : [])
  }, [savedFlowKey])

  async function saveWorkbook(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!workbook) return
    setPending(true); setFormError(''); setNotice('')
    const response = await fetch(`/api/workbooks/${workbook.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: editName || workbook.name, status: editStatus || workbook.status }) })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) setFormError(result.error ?? 'Workbook changes could not be saved.')
    else { setNotice('Workbook details updated.'); await mutate() }
    setPending(false)
  }

  async function togglePriority() {
    if (!workbook) return
    const response = await fetch(`/api/workbooks/${workbook.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ is_prioritized: !workbook.is_prioritized }) })
    if (!response.ok) setFormError('Priority could not be updated.')
    else { setNotice(workbook.is_prioritized ? 'Priority removed.' : 'Workbook prioritized.'); await mutate() }
  }

  async function deleteWorkbook() {
    if (!workbook || !window.confirm(`Delete “${workbook.name}” and all ${data.leads.length} records? This cannot be undone.`)) return
    setPending(true); setFormError(''); setNotice('')
    const response = await fetch(`/api/workbooks/${workbook.id}`, { method: 'DELETE' })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) { setFormError(result.error ?? 'The workbook could not be deleted.'); setPending(false); return }
    router.push('/admin/workbooks')
    router.refresh()
  }

  async function saveFlow() {
    if (!workbook) return
    setPending(true); setFormError(''); setNotice('')
    const { error: flowError } = await supabase.rpc('set_workbook_reporting_steps', { p_workbook_id: workbook.id, p_role_codes: flowRoleCodes })
    if (flowError) setFormError('The reporting flow could not be saved. Run supabase/manual-apply/09_reporting_flow.sql in Supabase first.')
    else { setNotice('Reporting flow saved for this workbook. Visibility and completion notices now follow it.'); await mutate() }
    setPending(false)
  }

  async function notifyAssignees(recipientId?: string) {
    if (!workbook) return
    setNotifyPending(true); setFormError(''); setNotice('')
    const notifyRes = await fetch('/api/notifications/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workbook_id: workbook.id, ...(recipientId ? { recipient_id: recipientId } : {}) }) })
    const notifyResult = await notifyRes.json().catch(() => ({}))
    if (!notifyRes.ok) { setFormError(notifyResult.error ?? 'Notifications could not be created.'); setNotifyPending(false); return }
    const ids = Array.isArray(notifyResult.ids) ? notifyResult.ids : []
    if (!ids.length) { setNotice(`${notifyResult.notified_count ?? 0} notification${notifyResult.notified_count === 1 ? '' : 's'} created, but none were queued for sending.`); setNotifyPending(false); return }
    const sendRes = await fetch('/api/notifications/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) })
    const sendResult = await sendRes.json().catch(() => ({}))
    if (!sendRes.ok) { setNotice(`${notifyResult.notified_count} notification${notifyResult.notified_count === 1 ? '' : 's'} created. Gmail sending is not yet configured — connect a Gmail account to deliver them.`); setNotifyPending(false); return }
    setNotice(`${notifyResult.notified_count} notification${notifyResult.notified_count === 1 ? '' : 's'} created. ${sendResult.sent ?? 0} email${sendResult.sent === 1 ? '' : 's'} sent${sendResult.failed ? `, ${sendResult.failed} failed` : ''}.`)
    setNotifyPending(false)
  }

  async function saveSourceValue(lead: Lead, field: Field) {
    const key = `${lead.id}:${field.field_key}`
    const nextValue = drafts[key]
    if (nextValue === undefined || nextValue === String(lead.source_values[field.field_key] ?? '')) return
    const sourceValues = { ...lead.source_values, [field.field_key]: nextValue }
    const { error: updateError } = await supabase.from('lead_records').update({ source_values: sourceValues }).eq('id', lead.id)
    if (updateError) setFormError(`Could not update ${field.label}.`)
    else { setNotice(`${field.label} updated.`); await mutate() }
  }

  async function saveUserValue(lead: Lead, field: Field, assignmentId: string | undefined, value: string) {
    setPending(true); setFormError(''); setNotice('')
    const response = await fetch('/api/assignment-field-values', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_id: lead.id, ...(assignmentId ? { assignment_id: assignmentId } : {}), field_id: field.id, value }),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) setFormError(result.error ?? `Could not update ${field.label}.`)
    else { setNotice(`${field.label} updated for ${ownerLabelFor(field)}.`); await mutate() }
    setPending(false)
  }

  async function assignSelected() {
    if (!data || !assigneeIds.length) return
    const leadIds = selectedLeadIds.length ? selectedLeadIds : data.leads.map((lead) => lead.id)
    if (!leadIds.length) return
    setPending(true); setFormError(''); setNotice('')
    const response = await fetch('/api/assignments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lead_ids: leadIds, assignee_ids: assigneeIds }) })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) setFormError(result.error ?? 'The leads could not be assigned.')
    else {
      const created = Number(result.assigned_count ?? 0)
      const skipped = Number(result.skipped_count ?? 0)
      setNotice(created
        ? `${created} assignment${created === 1 ? '' : 's'} created${skipped ? `; ${skipped} already existed and were skipped` : ''}. Email notices were added to the Supabase outbox.`
        : 'Those leads were already assigned to the selected team members, so nothing changed.')
      setSelectedLeadIds([]); setAssigneeIds([]); await mutate()
    }
    setPending(false)
  }

  function selectRowRange() {
    const from = Number(rowFrom)
    const to = Number(rowTo)
    if (!Number.isFinite(from) || !Number.isFinite(to) || !rowFrom || !rowTo) { setFormError('Enter a valid row range.'); return }
    const start = Math.min(from, to)
    const end = Math.max(from, to)
    const ids = (data?.leads ?? []).filter((lead) => lead.row_number >= start && lead.row_number <= end).map((lead) => lead.id)
    if (!ids.length) { setFormError(`No rows found between ${start} and ${end}.`); return }
    setFormError(''); setNotice(`${ids.length} row${ids.length === 1 ? '' : 's'} selected (${start}–${end}).`)
    setSelectedLeadIds(ids)
  }

  async function deleteSelectedRows() {
    if (!workbook || !selectedLeadIds.length) return
    if (!window.confirm(`Delete ${selectedLeadIds.length} selected row${selectedLeadIds.length === 1 ? '' : 's'} from "${workbook.name}"? This removes the records and their assignments.`)) return
    setPending(true); setFormError(''); setNotice('')
    const response = await fetch(`/api/workbooks/${workbook.id}/rows`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_ids: selectedLeadIds }),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) setFormError(result.error ?? 'Selected rows could not be deleted.')
    else {
      setNotice(`${result.deleted ?? selectedLeadIds.length} row${(result.deleted ?? selectedLeadIds.length) === 1 ? '' : 's'} deleted.`)
      setSelectedLeadIds([])
      await mutate()
    }
    setPending(false)
  }

  function downloadWorkbook() {
    if (!data || !workbook) return
    const rows = data.leads.map((lead) => {
      const assignments = assignmentsByLead.get(lead.id) ?? []
      const row: Record<string, unknown> = { 'Lead row': lead.row_number, ...lead.source_values }
      for (const field of userFields) {
        const owner = field.owner_profile_id
          ? assignments.find((item) => item.assigned_to === field.owner_profile_id)
          : [...assignments].find((item) => item.role_code === field.owner_role_code && item.assignment_field_values?.some((value) => value.field_id === field.id)) ?? assignments.find((item) => item.role_code === field.owner_role_code)
        const value = owner?.assignment_field_values.find((item) => item.field_id === field.id)?.value
        row[`${ownerLabelFor(field)} · ${field.label}`] = value ?? ''
      }
      row['Assigned to'] = assignments.map((item) => `${personById.get(item.assigned_to)?.full_name ?? 'User'} (${roleLabels.get(item.role_code) ?? item.role_code} · ${levelLabelFor(item.role_code)})`).join(', ')
      row['Assignment status'] = assignments.map((item) => `${roleLabels.get(item.role_code) ?? item.role_code}: ${item.status}`).join(', ')
      return row
    })
    const book = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), 'Leads')
    XLSX.writeFile(book, `${workbook.name.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase() || 'workbook'}.xlsx`)
  }

  function toggleLead(id: string) { setSelectedLeadIds((current) => current.includes(id) ? current.filter((leadId) => leadId !== id) : [...current, id]) }
  function toggleAssignee(id: string) { setAssigneeIds((current) => current.includes(id) ? current.filter((personId) => personId !== id) : [...current, id]) }

  if (isLoading) return <div className="empty-state"><LoaderCircle className="animate-spin" /></div>
  if (error || !data || !workbook) return <div className="notice" data-tone="error" role="alert">{error?.message ?? 'Workbook could not be loaded.'}</div>
  const allSelected = data.leads.length > 0 && selectedLeadIds.length === data.leads.length

  function renderAssignedTeam(lead: Lead | undefined, rowNumber: number) {
    if (!lead) return <span className="form-hint">—</span>
    const assignments = assignmentsByLead.get(lead.id) ?? []
    return <>
      {assignments.length ? <button type="button" className="assignee-trigger" data-assignee-trigger aria-expanded={openAssigneeLead === lead.id} aria-label={`View ${assignments.length} assignees for row ${rowNumber}`} onClick={(event) => toggleAssigneeMenu(lead.id, event)}><span className="status-dot" style={{ color: assignments.some((item) => item.status === 'assigned') ? '#c8102e' : '#6b6467' }} />{assignments.length} assigned<ChevronDown size={12} /></button> : <span className="form-hint">Unassigned</span>}
      {openAssigneeLead === lead.id && assigneeMenu && createPortal(<div className="assignee-menu" data-assignee-menu style={{ top: assigneeMenu.top, left: assigneeMenu.left, transform: assigneeMenu.above ? 'translateY(-100%)' : undefined }}><div className="assignee-menu-head">Assigned team · row {rowNumber}</div>{assignments.map((assignment) => { const name = personById.get(assignment.assigned_to)?.full_name ?? 'Team member'; return <div key={assignment.id} className="assignee-menu-row"><span className="status-dot" style={{ color: assignment.status === 'completed' ? '#6b6467' : '#c8102e', flex: '0 0 auto' }} /><div style={{ minWidth: 0, flex: 1 }}><div style={{ fontWeight: 650, fontSize: 11 }}>{name}</div><div className="form-hint">{roleLabels.get(assignment.role_code) ?? assignment.role_code} · {levelLabelFor(assignment.role_code)} · {assignment.status}</div></div><button type="button" className="quiet-button" disabled={notifyPending} onClick={() => { void notifyAssignees(assignment.assigned_to); setOpenAssigneeLead(null) }} title={`Email ${name}`}><Mail size={12} /> Email</button></div> })}</div>, document.body)}
    </>
  }

  function renderWorkbookUserCell(lead: Lead | undefined, field: Field, rowNumber: number) {
    if (!lead) return '—'
    const assignments = assignmentsByLead.get(lead.id) ?? []
    const ownerAssignment = field.owner_profile_id
      ? assignments.find((item) => item.assigned_to === field.owner_profile_id)
      : [...assignments].find((item) => item.role_code === field.owner_role_code && item.assignment_field_values?.some((value) => value.field_id === field.id))
        ?? assignments.find((item) => item.role_code === field.owner_role_code)
    const savedValue = ownerAssignment?.assignment_field_values.find((item) => item.field_id === field.id)?.value
    const draftKey = `${lead.id}:${field.id}`
    const value = userDrafts[draftKey] ?? (savedValue == null || savedValue === '' ? '' : String(savedValue))
    const commonProps = {
      'aria-label': `Row ${rowNumber} ${ownerLabelFor(field)} ${field.label}`,
      title: value || undefined,
      value,
      disabled: pending,
      onChange: (event: { target: { value: string } }) => setUserDrafts((current) => ({ ...current, [draftKey]: event.target.value })),
      onBlur: (event: { target: { value: string } }) => void saveUserValue(lead, field, ownerAssignment?.id, event.target.value),
    }
    if (field.input_type === 'dropdown') return <select {...commonProps} style={{ minWidth: 145, fontSize: 12 }}><option value="">Select…</option>{field.options.map((option) => <option value={option} key={option}>{option}</option>)}</select>
    if (field.input_type === 'textarea') return <textarea {...commonProps} rows={2} style={{ minWidth: 145, fontSize: 12 }} />
    return <input {...commonProps} type={field.input_type === 'date' || field.input_type === 'number' ? field.input_type : 'text'} style={{ minWidth: 145, fontSize: 12 }} />
  }

  return <>
    <div className="page-heading"><div><Link className="quiet-button" href="/admin/workbooks" style={{ marginBottom: 12, paddingLeft: 0 }}><ArrowLeft /> Back to workbooks</Link><div className="kicker">{workbook.categories?.name ?? 'Workbook'} · {data.leads.length} leads</div><h1>{workbook.name}</h1><p>{workbook.templates?.name ?? 'Template'} · Created {new Date(workbook.created_at).toLocaleDateString()}</p></div><div className="toolbar-actions"><button className="primary-button" onClick={() => notifyAssignees()} disabled={notifyPending || !data?.leads.length}>{notifyPending ? <LoaderCircle className="animate-spin" /> : <Bell />} Notify all assignees</button><button className="secondary-button" onClick={togglePriority}><Flag />{workbook.is_prioritized ? 'Prioritized' : 'Prioritize'}</button><button className="secondary-button" onClick={downloadWorkbook}><Download /> Download Excel</button><button className="danger-button" onClick={() => void deleteWorkbook()} disabled={pending} aria-label={`Delete ${workbook.name}`}><Trash2 /> Delete</button></div></div>
    {(notice || formError) && <div className="notice" data-tone={formError ? 'error' : undefined} role={formError ? 'alert' : 'status'}>{formError || notice}</div>}
    <section className="card card-pad">
      <div className="section-head" style={{ padding: '0 0 14px' }}><div><h2>Workbook settings</h2><p>Update the name and lifecycle status.</p></div><span className="status-pill" data-tone={workbookStatusTone(workbook.status)}><span className="status-dot" />{workbookStatusLabel(workbook.status)}</span></div>
      <form onSubmit={saveWorkbook}><div className="form-grid"><div className="form-field"><label htmlFor="edit-name">Workbook name</label><input id="edit-name" value={editName || workbook.name} onChange={(event) => setEditName(event.target.value)} maxLength={120} /></div><div className="form-field"><label htmlFor="edit-status">Status</label><select id="edit-status" value={editStatus || (workbook.status === 'completed' ? 'closed' : workbook.status)} onChange={(event) => setEditStatus(event.target.value)}>{WORKBOOK_STATUSES.map((item) => <option value={item.value} key={item.value}>{item.label}</option>)}</select></div></div><div className="form-actions"><button className="primary-button" disabled={pending}>{pending ? <LoaderCircle className="animate-spin" /> : <Save />} Save workbook</button></div></form>
    </section>
    <section className="card section-card">
      <div className="section-head"><div><h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}><GitBranch size={17} /> Reporting & notification flow</h2><p>This workbook's own flow. Lowest role first; each step sees every column below it and completion emails go to the next step up plus head office. Changing this does not change the template.</p></div><button className="primary-button" onClick={() => void saveFlow()} disabled={pending}><Save /> Save flow</button></div>
      <div style={{ padding: '0 16px 16px' }}>
        <ReportingFlowEditor value={flowRoleCodes} onChange={setFlowRoleCodes} roles={data.roles} disabled={pending} emptyHint="No flow set for this workbook. Only assigned people and head office will be able to see its leads." />
        {flowSteps.length ? <div className="table-wrap" style={{ marginTop: 14 }}><table className="data-table"><thead><tr><th>Level</th><th>Role</th><th>People at this level</th></tr></thead><tbody>{flowSteps.map((step) => <tr key={step.role_code}><td><span className="status-pill"><span className="status-dot" />Level {step.step_order}</span></td><td>{roleLabels.get(step.role_code) ?? step.role_code}</td><td style={{ whiteSpace: 'normal' }}>{(data.people ?? []).filter((person) => person.is_active && person.role_code === step.role_code).map((person) => person.full_name).join(', ') || '—'}</td></tr>)}</tbody></table></div> : null}
        <div className="notice" style={{ marginTop: 14 }}><GitBranch /> Completing work notifies the next level up this chain plus head office. Head office sees every column regardless of its position.</div>
      </div>
    </section>
    <section className="card section-card"><div className="section-head"><div><h2>Move leads to your team</h2><p>{selectedLeadIds.length ? `${selectedLeadIds.length} leads selected` : 'Select rows below, or leave empty to assign every lead.'} Each selected lead receives a separate assignment for every chosen person, and re-running this only adds people who do not already have it.</p></div><button className="primary-button" onClick={assignSelected} disabled={pending || !assigneeIds.length || !data.leads.length}>{pending ? <LoaderCircle className="animate-spin" /> : <Send />} Assign leads</button></div>
      {assignablePeople.length ? <div className="toolbar-row" style={{ justifyContent: 'flex-start', flexWrap: 'wrap' }}>{assignablePeople.map((person) => { const order = assigneeIds.indexOf(person.id); const selected = order >= 0; return <label key={person.id} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '7px 10px', border: `1px solid ${selected ? '#e7a9b2' : 'var(--border)'}`, background: selected ? '#fffafb' : '#fff', borderRadius: 8, cursor: 'pointer' }}><input type="checkbox" checked={selected} onChange={() => toggleAssignee(person.id)} /><span style={{ width: 18, height: 18, borderRadius: '50%', display: 'grid', placeItems: 'center', background: selected ? '#c8102e' : '#f3eef0', color: selected ? '#fff' : '#8a8083', fontSize: 10, fontWeight: 700, flexShrink: 0 }}>{selected ? order + 1 : '·'}</span><span style={{ fontSize: 11, fontWeight: 600 }}>{person.full_name}</span><span className="form-hint">{roleLabels.get(person.role_code) ?? person.role_code}{flowStepByRole.has(person.role_code) ? ` · Level ${flowStepByRole.get(person.role_code)}` : ' · role will be added to flow'}</span></label>})}</div> : <div className="toolbar-row"><span className="form-hint">No active assignees available. Add users from People & access.</span></div>}
      {assigneeIds.length ? <div className="notice" style={{ margin: '12px 16px 16px' }}><Send /> <span><strong>Hand-off chain:</strong> {assigneeIds.map((id, index) => { const person = personById.get(id); const roleCode = person?.role_code ?? ''; return <span key={id}>{index > 0 ? ' → ' : ''}{person?.full_name ?? 'Team member'} ({roleLabels.get(roleCode) ?? roleCode} · {flowStepByRole.has(roleCode) ? `level ${flowStepByRole.get(roleCode)}` : 'level added on save'})</span> })}</span></div> : null}
    </section>
    <section className="card section-card"><div className="section-head"><div><h2>Lead records</h2><p>Rows above the chosen data-start row are shown as red headings; that row onward is data. Head office can edit both source and user columns here; imported source data stays read-only for assignees. Editing a user column saves it against its owner and assigns that person to the row if needed.</p></div><span className="status-pill">{data.leads.length.toLocaleString()} rows</span></div>
      <div className="toolbar-row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="form-hint">Row range</span>
          <input aria-label="Row range from" placeholder="From" value={rowFrom} onChange={(event) => setRowFrom(event.target.value)} style={{ width: 88 }} />
          <input aria-label="Row range to" placeholder="To" value={rowTo} onChange={(event) => setRowTo(event.target.value)} style={{ width: 88 }} />
          <button type="button" className="secondary-button" onClick={selectRowRange} disabled={!data.leads.length}>Select range</button>
          <span className="form-hint">{selectedLeadIds.length ? `${selectedLeadIds.length} selected` : 'No rows selected'}</span>
        </div>
        <button type="button" className="danger-button" onClick={() => void deleteSelectedRows()} disabled={pending || !selectedLeadIds.length}><Trash2 /> Delete selected rows</button>
      </div>
      {!data.leads.length ? <div className="empty-state"><h3>This workbook has no records</h3><p>Upload a CSV or Excel file to populate the workbook.</p></div> : <div className="table-wrap"><table className="data-table"><tbody><WorksheetGrid sheetCells={workbook.sheet_cells ?? []} sheetMerges={workbook.sheet_merges ?? []} dataStartRow={workbook.sheet_cells?.length ? (workbook.data_start_row ?? 1) : 1} columnCount={workbook.column_count ?? workbook.sheet_cells?.[0]?.length ?? 0} sourceFields={sourceFields} userFields={userFields} leads={data.leads} leadingHeader={<input type="checkbox" aria-label="Select all leads" checked={allSelected} onChange={() => setSelectedLeadIds(allSelected ? [] : data.leads.map((lead) => lead.id))} />} leadingForRow={(lead, rowNumber) => <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><input type="checkbox" aria-label={`Select lead row ${rowNumber}`} checked={Boolean(lead && selectedLeadIds.includes(lead.id))} onChange={() => { if (lead) toggleLead(lead.id) }} /><strong>{rowNumber}</strong></span>} trailingHeader="Assigned team" trailingForRow={renderAssignedTeam} renderSourceCell={(lead, field, value, rowNumber) => lead ? <input aria-label={`Row ${rowNumber} ${field.label}`} title={drafts[`${lead.id}:${field.field_key}`] ?? value} value={drafts[`${lead.id}:${field.field_key}`] ?? value} type={field.input_type === 'date' ? 'date' : field.input_type === 'number' ? 'number' : 'text'} onChange={(event) => setDrafts((current) => ({ ...current, [`${lead.id}:${field.field_key}`]: event.target.value }))} onBlur={() => void saveSourceValue(lead, field)} style={{ minWidth: 70, fontSize: 12 }} /> : value} renderUserCell={renderWorkbookUserCell} userHeaderFor={(field) => `${ownerLabelFor(field)} · ${field.label}`} /></tbody></table></div>}
    </section>
    {data.assignments.some((assignment) => assignment.assignment_field_values?.length) && <section className="card section-card"><div className="section-head"><div><h2>Team updates</h2><p>Role-specific values are visible according to the reporting hierarchy.</p></div></div><div className="table-wrap"><table className="data-table"><thead><tr><th>Lead row</th><th>Team member</th><th>Role</th><th>Flow level</th><th>Status</th><th>Submitted fields</th><th>Last update</th></tr></thead><tbody>{data.assignments.filter((assignment) => assignment.assignment_field_values?.length).map((assignment) => <tr key={assignment.id}><td>{data.leads.find((lead) => lead.id === assignment.lead_id)?.row_number ?? '—'}</td><td>{personById.get(assignment.assigned_to)?.full_name ?? 'Team member'}</td><td>{roleLabels.get(assignment.role_code) ?? assignment.role_code}</td><td>{levelLabelFor(assignment.role_code)}</td><td>{assignment.status}</td><td>{assignment.assignment_field_values.map((value) => { const field = data.fields.find((item) => item.id === value.field_id); return field ? `${ownerLabelFor(field)} · ${field.label}: ${String(value.value ?? '')}` : '' }).filter(Boolean).join(' · ')}</td><td>{new Date(assignment.assignment_field_values[0].updated_at).toLocaleString()}</td></tr>)}</tbody></table></div></section>}
    <div className="notice"><Check /> Assignment notifications are recorded in the Supabase outbox. Google Mail API delivery will begin once its sender credential is connected; no third-party mail sender is used.</div>
  </>
}
