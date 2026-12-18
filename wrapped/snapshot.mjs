export function snapshotLookup(snapshot, allowed, year, cutoff) {
  const records = new Map(Object.entries(snapshot.records));
  if (snapshot.year !== year || snapshot.cutoff !== cutoff || records.size !== allowed.size)
    throw Error("Snapshot configuration mismatch");
  for (const id of allowed) {
    const d = records.get(id);
    if (!d?.played || d.year !== year || d.cutoff !== cutoff || !d.usd)
      throw Error("Invalid pilot record");
  }
  return (id) => records.get(id) ?? null;
}
