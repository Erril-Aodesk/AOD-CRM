import { useState } from 'react'
import * as XLSX from 'xlsx'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import { coerceDefaultValue } from '../components/DynamicField'
import { matchField } from '../lib/fieldMatch'
import { fetchAllPages } from '../lib/fetchAllPages'
import { Upload, CheckCircle2, AlertTriangle } from 'lucide-react'

const normalizePhone = (v) => String(v ?? '').replace(/[^0-9]/g, '')

const describeError = (e) =>
  [e?.message || String(e), e?.details, e?.hint, e?.code && `code ${e.code}`].filter(Boolean).join(' — ')

export default function ImportExcel() {
  const { objectTypes, fields, perms, profile } = useAuth()
  const creatable = objectTypes.filter(ot => perms?.canCreate(ot.id))
  const [otId, setOtId] = useState('')
  const [rows, setRows] = useState([])
  const [headers, setHeaders] = useState([])
  const [map, setMap] = useState({})
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const defs = fields.filter(f => f.object_type_id === otId).sort((a,b)=>a.sort_order-b.sort_order)

  const onFile = async (file) => {
    setError(null)
    setResult(null)
    let json
    try {
      const buf = await file.arrayBuffer()
      const wb = XLSX.read(buf)
      const ws = wb.Sheets[wb.SheetNames[0]]
      json = XLSX.utils.sheet_to_json(ws, { defval: '' })
    } catch (e) {
      setRows([]); setHeaders([])
      setError({ title: `Couldn't read "${file.name}"`, messages: [describeError(e)] })
      return
    }
    if (!json.length) {
      setRows([]); setHeaders([])
      setError({ title: `No rows found in "${file.name}"`, messages: ['The first sheet is empty, or has a header row but no data under it.'] })
      return
    }
    setRows(json)
    const hs = json.length ? Object.keys(json[0]) : []
    setHeaders(hs)
    // auto-map by matching header to field label/key
    const auto = {}
    defs.forEach(f => {
      const hit = hs.find(h => h.toLowerCase() === f.label.toLowerCase() || h.toLowerCase() === f.key.toLowerCase())
      if (hit) auto[f.key] = hit
    })
    setMap(auto)
    setResult(null)
  }

  const isBlank = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)

  const runImport = async () => {
    setBusy(true); setError(null); setResult(null)
    try {
      await doImport()
    } catch (e) {
      setError({ title: 'Import stopped — nothing further was saved', messages: [describeError(e)] })
    } finally {
      setBusy(false)
    }
  }

  const doImport = async () => {
    const ot = objectTypes.find(o => o.id === otId)
    if (!ot) throw new Error('Record type not found. Refresh the page and try again.')
    if (!profile?.id) throw new Error('Your profile has not loaded. Sign out and back in, then try again.')

    // Duplicate check is keyed on whichever field is the phone field for this
    // record type, and only runs if that field is actually mapped to a column.
    const phoneField = matchField(defs, { type: 'phone', keys: ['phone', 'phone_number', 'mobile'] })
    const phoneKey = phoneField && map[phoneField.key] ? phoneField.key : null
    const statusField = defs.find(f => f.is_status_field)

    // recordId -> normalized phone, looked up only for the phone numbers in
    // this file (via the find_ids_by_normalized_phone RPC) rather than paging
    // through every existing record of this type — this scales with the size
    // of the file being imported, not the size of the table.
    const phoneToId = new Map()
    if (phoneKey) {
      const filePhones = [...new Set(rows.map(row => normalizePhone(row[map[phoneKey]])).filter(Boolean))]
      if (filePhones.length > 0) {
        const { data, error } = await supabase.rpc('find_ids_by_normalized_phone', {
          p_object_type_id: otId, p_field_key: phoneKey, p_phones: filePhones
        })
        if (!error && data) {
          data.forEach(r => phoneToId.set(r.phone_digits, r.id))
        } else {
          // Fallback if the RPC hasn't been deployed yet — same result, slower.
          // Throws on a failed page: a partial phone list would let duplicates
          // through, so the import must stop rather than carry on with it.
          const existing = await fetchAllPages(
            () => supabase.from('records').select(`id, value:data->>${phoneKey}`).eq('object_type_id', otId),
            undefined,
            { throwOnError: true }
          ).catch(e => { throw new Error(`Couldn't check existing leads for duplicate phone numbers: ${describeError(e)}`) })
          existing.forEach(r => { const n = normalizePhone(r.value); if (n) phoneToId.set(n, r.id) })
        }
      }
    }

    const payload = []
    const mergeGroups = new Map() // existing record id -> array of explicit-only data objects
    const fileSeenPhones = new Set()
    let duplicates = 0

    rows.forEach(row => {
      // Full data, WITH default_value fallback — used only when this row
      // turns out to be a brand-new record (e.g. Status defaults to "New").
      const fullData = {}
      // Explicit-only data, built alongside fullData: never includes the
      // status field (excluded categorically, no exceptions), and never
      // includes a default_value fallback for anything else either — only
      // a column that was actually mapped AND has a real, non-blank cell
      // value for this row counts. This is what a duplicate gets merged
      // from, so an unmapped/blank cell can never masquerade as real input
      // and overwrite something already on the existing record.
      const explicitData = {}

      defs.forEach(f => {
        const h = map[f.key]
        let val = h ? row[h] : undefined
        if (h) {
          if (f.field_type === 'number' || f.field_type === 'currency') val = val === '' ? '' : Number(val)
          if (f.field_type === 'boolean') val = ['true','yes','1','y'].includes(String(val).toLowerCase())
        }

        if (h && val !== undefined && val !== '' && f.id !== statusField?.id) {
          explicitData[f.key] = val
        }

        let fullVal = val
        if (fullVal === undefined || fullVal === '') {
          const dv = coerceDefaultValue(f)
          if (dv !== undefined) fullVal = dv
        }
        if (fullVal !== undefined && fullVal !== '') fullData[f.key] = fullVal
      })

      const n = phoneKey && fullData[phoneKey] ? normalizePhone(fullData[phoneKey]) : ''
      if (n && phoneToId.has(n)) {
        // Matches a record already in the database — merge the explicit-only
        // data into it instead of inserting a duplicate.
        const id = phoneToId.get(n)
        if (!mergeGroups.has(id)) mergeGroups.set(id, [])
        mergeGroups.get(id).push(explicitData)
        return
      }
      if (n && fileSeenPhones.has(n)) {
        // Same phone appears twice in this file, neither matching an
        // existing record — nothing to merge into yet, so just skip the repeat.
        duplicates++
        return
      }
      if (n) fileSeenPhones.add(n)
      payload.push({ org_id: ot.org_id, object_type_id: otId, owner_id: ot.default_agent_id || profile.id, created_by: profile.id, data: fullData })
    })

    // message -> number of rows it affected, so the same error repeated across
    // many batches shows once with a count instead of flooding the page.
    const problems = new Map()
    const addProblem = (msg, n) => problems.set(msg, (problems.get(msg) || 0) + n)

    // insert new records in chunks of 500
    let ok = 0, fail = 0
    for (let i = 0; i < payload.length; i += 500) {
      const batch = payload.slice(i, i+500)
      const { error, count } = await supabase.from('records').insert(batch, { count: 'exact' })
      if (error) {
        fail += batch.length
        addProblem(`Adding new leads failed: ${describeError(error)}`, batch.length)
      } else ok += (count ?? batch.length)
    }

    // Fill in only whatever's currently blank on each matched existing
    // record — anything already filled in is left alone, "Assigned to"
    // (owner_id) is never touched by an import, and Status can never appear
    // here at all since it was excluded from explicitData above.
    let updated = 0, updateFail = 0
    if (mergeGroups.size > 0) {
      const ids = [...mergeGroups.keys()]
      // Chunked because the ids go in the request URL, which a few hundred
      // UUIDs would push past the server's length limit.
      const currentById = new Map()
      let readErr = null
      for (let i = 0; i < ids.length && !readErr; i += 200) {
        const { data, error } = await supabase.from('records').select('id, data').in('id', ids.slice(i, i + 200))
        if (error) readErr = error
        else data.forEach(r => currentById.set(r.id, { ...(r.data || {}) }))
      }
      if (readErr) {
        // Without the current values there's no way to tell which fields are
        // blank, so skip merging entirely rather than risk overwriting.
        updateFail = ids.length
        addProblem(`Couldn't load the existing leads to fill in their missing details: ${describeError(readErr)}`, ids.length)
      }
      for (const [id, incomingRows] of readErr ? [] : mergeGroups) {
        if (!currentById.has(id)) {
          updateFail++
          addProblem('A matching existing lead could not be opened (you may not have access to it)', 1)
          continue
        }
        const merged = currentById.get(id)
        let changed = false
        incomingRows.forEach(incoming => {
          Object.entries(incoming).forEach(([k, v]) => {
            if (isBlank(merged[k])) { merged[k] = v; changed = true }
          })
        })
        if (changed) {
          const { error, count } = await supabase.from('records').update({ data: merged }, { count: 'exact' }).eq('id', id)
          if (error) {
            updateFail++
            addProblem(`Filling in missing details on an existing lead failed: ${describeError(error)}`, 1)
          } else if (count === 0) {
            // RLS hides a blocked update as "0 rows changed" rather than an error.
            updateFail++
            addProblem('Filling in missing details on an existing lead was blocked (your role may not have Edit access to it)', 1)
          } else updated++
        }
      }
    }

    setResult({ ok, fail, duplicates, updated, updateFail })
    if (problems.size > 0) {
      setError({
        title: 'Some rows were not saved',
        messages: [...problems].map(([msg, n]) => n > 1 ? `${msg} (${n} rows)` : msg)
      })
    }
  }

  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="text-xl font-semibold">Import from Excel</h1>
      <p className="mt-1 text-sm text-muted">Upload an .xlsx file, map its columns to fields, and create records in bulk.</p>

      <div className="card mt-5 p-5 space-y-5">
        <div>
          <label className="label">Record type</label>
          <select className="input" value={otId} onChange={e => { setOtId(e.target.value); setRows([]); setHeaders([]); setError(null); setResult(null) }}>
            <option value="">Choose a record type…</option>
            {creatable.map(ot => <option key={ot.id} value={ot.id}>{ot.name}</option>)}
          </select>
          {creatable.length === 0 && (
            <p className="mt-2 text-sm text-muted">
              Your role isn't allowed to create any record type, so there's nothing to import into.
              Ask a Super Admin to turn on <strong>Create</strong> for your role in Admin → Permissions, then sign out and back in.
            </p>
          )}
        </div>

        {otId && (
          <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-line py-8 text-muted hover:bg-black/[.02]">
            <Upload size={22} />
            <span className="text-sm">{rows.length ? `${rows.length} rows loaded — choose another file to replace` : 'Click to choose an .xlsx / .csv file'}</span>
            <input type="file" accept=".xlsx,.xls,.csv" className="hidden"
              onChange={e => e.target.files[0] && onFile(e.target.files[0])} />
          </label>
        )}

        {headers.length > 0 && (
          <div>
            <p className="label">Map columns</p>
            <div className="space-y-2">
              {defs.map(f => (
                <div key={f.id} className="flex items-center gap-3">
                  <span className="w-40 shrink-0 truncate text-sm">{f.label}</span>
                  <select className="input" value={map[f.key] || ''}
                    onChange={e => setMap(m => ({ ...m, [f.key]: e.target.value }))}>
                    <option value="">— skip —</option>
                    {headers.map(h => <option key={h} value={h}>{h}</option>)}
                  </select>
                </div>
              ))}
            </div>
            <button className="btn-primary mt-4" disabled={busy} onClick={runImport}>
              {busy ? 'Importing…' : `Import ${rows.length} records`}
            </button>
          </div>
        )}

        {result && (
          <div className="flex items-center gap-2 rounded-lg bg-ok/10 px-3 py-2 text-sm text-ok">
            <CheckCircle2 size={16} /> Imported {result.ok} new record{result.ok === 1 ? '' : 's'}
            {result.updated ? `, filled in missing details (never Status) on ${result.updated} existing record${result.updated === 1 ? '' : 's'} matched by phone number` : ''}
            {result.duplicates ? `, skipped ${result.duplicates} duplicate${result.duplicates === 1 ? '' : 's'} within the file` : ''}
            {result.fail ? `, ${result.fail} failed` : ''}
            {result.updateFail ? `, ${result.updateFail} existing record${result.updateFail === 1 ? '' : 's'} could not be updated` : ''}.
          </div>
        )}

        {error && (
          <div className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
            <p className="flex items-center gap-2 font-medium"><AlertTriangle size={16} /> {error.title}</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-6">
              {error.messages.map((m, i) => <li key={i} className="break-words">{m}</li>)}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}
