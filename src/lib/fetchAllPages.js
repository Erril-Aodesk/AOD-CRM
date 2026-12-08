// Pages through every matching row in 1000-row chunks — Supabase caps a plain
// select() at 1000, and these can all run well past that on an active org.
// buildQuery is a factory (not a pre-built query) so each page issues a fresh
// request rather than mutating and re-awaiting the same builder instance.
// By default a failed page just ends the loop with whatever was fetched so far;
// pass { throwOnError: true } where a partial result would be unsafe.
export async function fetchAllPages(buildQuery, pick, { throwOnError = false } = {}) {
  const results = []
  let from = 0
  const chunk = 1000
  while (true) {
    const { data, error } = await buildQuery().range(from, from + chunk - 1)
    if (error && throwOnError) throw error
    if (!data || data.length === 0) break
    results.push(...(pick ? data.map(pick) : data))
    if (data.length < chunk) break
    from += chunk
  }
  return results
}
