import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getHeadOfficeActor } from '@/lib/crm/server-auth'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CHUNK = 400

type MergeRange = { s: { r: number; c: number }; e: { r: number; c: number } }

function adjustMerges(merges: MergeRange[], deletedSheetRows: Set<number>): MergeRange[] {
  const deleted = [...deletedSheetRows].sort((a, b) => a - b)
  const out: MergeRange[] = []
  for (const merge of merges) {
    let { s: { r: sr, c: sc }, e: { r: er, c: ec } } = merge
    // Drop merges fully inside deleted rows.
    let removed = 0
    let fullyDeleted = true
    for (let r = sr; r <= er; r++) {
      if (!deletedSheetRows.has(r)) { fullyDeleted = false }
    }
    if (fullyDeleted) continue
    // Shrink edges that fall on deleted rows.
    while (sr <= er && deletedSheetRows.has(sr)) sr++
    while (er >= sr && deletedSheetRows.has(er)) er--
    if (sr > er) continue
    // Shift by number of deleted rows above.
    const shiftStart = deleted.filter((r) => r < sr).length
    const shiftEnd = deleted.filter((r) => r <= er).length
    sr -= shiftStart
    er -= shiftEnd
    if (sr > er) continue
    out.push({ s: { r: sr, c: sc }, e: { r: er, c: ec } })
  }
  return out
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getHeadOfficeActor()
  if (actor.error) return NextResponse.json({ error: actor.error }, { status: actor.error === 'unauthorized' ? 401 : 403 })

  const { id: workbookId } = await params
  if (!UUID.test(workbookId)) return NextResponse.json({ error: 'Invalid workbook.' }, { status: 400 })

  const body = await request.json().catch(() => null) as null | { lead_ids?: string[] }
  const leadIds = [...new Set((body?.lead_ids ?? []).filter((value): value is string => typeof value === 'string' && UUID.test(value)))]
  if (!leadIds.length) return NextResponse.json({ error: 'Select at least one row to delete.' }, { status: 400 })
  if (leadIds.length > 5000) return NextResponse.json({ error: 'Select fewer rows at a time.' }, { status: 400 })

  const admin = createAdminClient()
  const { data: workbook, error: workbookError } = await admin
    .from('workbooks')
    .select('id,sheet_cells,sheet_merges,data_start_row,column_count')
    .eq('id', workbookId)
    .maybeSingle()
  if (workbookError || !workbook) return NextResponse.json({ error: 'Workbook could not be found.' }, { status: 404 })

  // Confirm selected leads belong to this workbook.
  const leads: Array<{ id: string; row_number: number }> = []
  for (let i = 0; i < leadIds.length; i += CHUNK) {
    const { data, error } = await admin
      .from('lead_records')
      .select('id,row_number')
      .eq('workbook_id', workbookId)
      .in('id', leadIds.slice(i, i + CHUNK))
    if (error) return NextResponse.json({ error: 'Selected rows could not be checked.' }, { status: 500 })
    leads.push(...((data ?? []) as Array<{ id: string; row_number: number }>))
  }
  if (!leads.length) return NextResponse.json({ error: 'The selected rows were not found in this workbook.' }, { status: 404 })

  const deleteIds = leads.map((lead) => lead.id)
  for (let i = 0; i < deleteIds.length; i += CHUNK) {
    const { error } = await admin.from('lead_records').delete().in('id', deleteIds.slice(i, i + CHUNK))
    if (error) return NextResponse.json({ error: 'Selected rows could not be deleted.' }, { status: 500 })
  }

  const sheetCells = Array.isArray(workbook.sheet_cells) ? (workbook.sheet_cells as string[][]) : []
  const sheetMerges = Array.isArray(workbook.sheet_merges) ? (workbook.sheet_merges as MergeRange[]) : []
  const hasGrid = sheetCells.length > 0

  if (hasGrid) {
    const deletedSheetRows = new Set(leads.map((lead) => Math.max(0, Number(lead.row_number) - 1)))
    const nextCells = sheetCells.filter((_, index) => !deletedSheetRows.has(index))
    const nextMerges = adjustMerges(sheetMerges, deletedSheetRows)

    const { error: updateWorkbookError } = await admin
      .from('workbooks')
      .update({ sheet_cells: nextCells, sheet_merges: nextMerges, column_count: workbook.column_count ?? nextCells[0]?.length ?? 0 })
      .eq('id', workbookId)
    if (updateWorkbookError) return NextResponse.json({ error: 'Rows were deleted, but the workbook grid could not be updated.' }, { status: 500 })

    // Reindex remaining lead row_numbers to match new sheet positions.
    const remaining: Array<{ id: string; row_number: number }> = []
    for (let from = 0; from < 20000; from += 1000) {
      const { data, error } = await admin
        .from('lead_records')
        .select('id,row_number')
        .eq('workbook_id', workbookId)
        .order('row_number')
        .range(from, from + 999)
      if (error) return NextResponse.json({ error: 'Rows were deleted, but row numbering could not be refreshed.' }, { status: 500 })
      const page = (data ?? []) as Array<{ id: string; row_number: number }>
      remaining.push(...page)
      if (page.length < 1000) break
    }

    // Map old row number to new row number by removing deleted positions.
    const deletedNumbers = leads.map((lead) => Number(lead.row_number)).sort((a, b) => a - b)
    const updates: Array<{ id: string; row_number: number }> = []
    for (const row of remaining) {
      const shift = deletedNumbers.filter((n) => n < row.row_number).length
      const nextNumber = row.row_number - shift
      if (nextNumber !== row.row_number) updates.push({ id: row.id, row_number: nextNumber })
    }
    for (const row of updates) {
      const { error } = await admin.from('lead_records').update({ row_number: row.row_number }).eq('id', row.id)
      if (error) return NextResponse.json({ error: 'Rows were deleted, but row numbering could not be refreshed.' }, { status: 500 })
    }
  }

  return NextResponse.json({ deleted: deleteIds.length })
}
