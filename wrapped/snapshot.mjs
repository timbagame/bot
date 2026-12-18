export function snapshotLookup(snapshot, year, cutoff) {
  const records = new Map(Object.entries(snapshot.records));
  if (
    snapshot.year !== year ||
    snapshot.cutoff !== cutoff ||
    !records.size ||
    snapshot.scope !== "all-mappings"
  )
    throw Error("Snapshot configuration mismatch");
  for (const [id, d] of records) {
    if (!/^[1-9]\d{0,15}$/.test(id) || !d?.played || d.year !== year || d.cutoff !== cutoff)
      throw Error("Invalid recap record");
  }
  return (id) => records.get(id) ?? null;
}
