# Timba annual game aggregation

Node 24 ESM, no external dependencies. Run tests with `node --test index.check.mjs`.

    import {aggregate} from "./index.mjs";
    const summary = aggregate(rows, { year: 2026, cutoff: Date.UTC(2027,0,1)/1000 });

Supply a flat list of all pages for one verified wallet on one Solana network. Replace gameKey with a stable unique string id, and compare winner to the wallet server-side to set the boolean won. Timestamps and exclusive cutoff use Unix seconds UTC. For a year in progress, pass the actual snapshot cutoff. The caller must verify complete pagination, consistent snapshots and historical coverage before publishing totals. A zero warning count cannot detect entirely absent pages or missing events. Re-fetch when duplicates suggest pagination drift.

Only completed, joined player rows contribute to days, months (January first), first, last and played. The created count includes completed giveaways organized without playing. Active and cancelled are counted across the full input, outside counts completed rows beyond the date window. Conflicting duplicates are excluded altogether. If coverage.rejected is positive, treat the summary as partial.

Each entry of sums is keyed by the exact mint and includes coinflip counts won/lost, giveaway counts entered/gifts, and integer base-unit strings for gain (winning payout less own stake), loss (lost stakes), net (gain minus loss), and prize (gross giveaway payouts). No gas, tips or organizer costs are included. Do not combine different mints. The caller resolves token metadata and decimals using a trusted registry. A mint with no valid player rows is omitted.

Assumes one equal stake per participant and that the payout is already net of the fee. Coinflip pot conservation is validated. Unsafe numeric amounts are rejected. Pass exact unsigned decimal strings for larger amounts. Never derive money from floats or rounded display values.
