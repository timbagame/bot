#!/usr/bin/env bash
# Merges what the parts of scripts/rust-mutants.sh found, for scripts/mutants-comment.sh.
# Usage: scripts/merge-rust-mutants.sh RESULTS PARTS OUTPUT
#   RESULTS  one directory for each part, named after its place in the list
#   PARTS    the JSON list that `scripts/rust-mutants.sh BASE parts` printed
set -euo pipefail
usage='Usage: scripts/merge-rust-mutants.sh RESULTS PARTS OUTPUT'
results=${1:?$usage} parts=${2:?$usage} output=${3:?$usage}
mkdir -p "$output"
: > "$output/lived.txt"
caught=0 total=0
for index in $(jq -r 'keys[]' <<< "$parts"); do
  # A part that broke or ran out of time has no tally, so its mutants are in no list.
  if ! read -r part_caught _ part_total 2>/dev/null < "$results/$index/tally.txt"; then
    echo "Part $(jq -r ".[$index]" <<< "$parts") has no results. Run its job again." >> "$output/lived.txt"
    continue
  fi
  cat "$results/$index/lived.txt" >> "$output/lived.txt"
  caught=$((caught + part_caught)) total=$((total + part_total))
done
jq -r 'length as $run | (.[0] // "0/0" | split("/")[1] | tonumber) as $all
  | select($run < $all) | "Only \($run) of \($all) parts ran, because the change is large."' <<< "$parts" >> "$output/lived.txt"
echo "$caught of $total" > "$output/tally.txt"
