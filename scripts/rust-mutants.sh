#!/usr/bin/env bash
# Mutation testing of the Rust crates: cargo-mutants changes the code in small ways, such as
# flipping a comparison or emptying a function, and runs the tests for each change. A change no
# test notices is code whose behavior nothing checks.
# Usage: scripts/rust-mutants.sh BASE         mutants in the lines of crates/*/src changed since BASE
#        scripts/rust-mutants.sh BASE K/N     part K of N of them, counted from 0
#        scripts/rust-mutants.sh BASE parts   the parts to run, as a JSON list such as ["0/2","1/2"].
#                                             A large change gets a sample: 8 parts of all files
# Results land in build/rust-mutants, or MUTANTS_OUTPUT: lived.txt and tally.txt for
# scripts/mutants-comment.sh, and everything else in mutants.out. Exits 0 when the run finished,
# whatever it found.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
base=${1:?Usage: scripts/rust-mutants.sh BASE [K/N | parts]}
part=${2:-}
output=${MUTANTS_OUTPUT:-build/rust-mutants}
mkdir -p "$output"
rm -rf "$output/lived.txt" "$output/tally.txt" "$output/mutants.out"
diff="$output/changes.diff"
git diff "$(git merge-base "$base" HEAD)" HEAD -- 'crates/*/src/*.rs' > "$diff"
if [[ $part == parts ]]; then
  count=0
  if [[ -s $diff ]]; then
    # On its own line, so a list that fails stops here instead of counting as no mutants.
    mutants=$(cargo mutants --list --workspace --in-diff "$diff")
    count=$(grep -c . <<< "$mutants" || true)
  fi
  # A part of 150 takes about an hour on a GitHub runner, which stops a job after six.
  jq -cn --argjson count "$count" '($count / 150 | ceil) as $parts | ([$parts, 8] | min) as $run
    | [range($run) | "\(. * $parts / $run | floor)/\($parts)"]'
  exit 0
fi
if [[ ! -s $diff ]]; then
  echo 'No Rust changes to mutate.'
  exit 0
fi
# .config/nextest.toml
export NEXTEST_PROFILE=mutants
args=(--workspace --test-workspace true --no-shuffle --output "$output" --in-diff "$diff"
  --timeout "${MUTANTS_TIMEOUT:-300}"
  # Done below, for all packages.
  --baseline skip)
# A CI checkout is disposable: mutate it in place, so the restored build cache serves every
# mutant. Elsewhere cargo-mutants works on a copy.
if [[ -n ${CI:-} ]]; then args+=(--in-place); fi
if [[ -n $part ]]; then args+=(--shard "$part"); fi
# A mutant can allocate forever and shut the runner down, which loses every result. With a limit
# the test aborts and the mutant counts as caught. Only test programs get it, not rustc. Each test
# is a program of its own, and one runs on each core: 8 GiB together, half of a hosted runner.
if command -v prlimit >/dev/null; then
  # The tests write many small databases, which is slow on a disk.
  export "CARGO_TARGET_$(uname -m | tr '[:lower:]' '[:upper:]')_UNKNOWN_LINUX_GNU_RUNNER=env TMPDIR=/dev/shm prlimit --as=$((2 << 30))"
fi
# Each mutant runs the tests of all packages. One that fails without any change would count every
# mutant as caught, and cargo-mutants itself only checks the packages it mutates.
cargo nextest run --cargo-profile mutants --workspace --locked
status=0
cargo mutants "${args[@]}" || status=$?
# Missed mutants (2) and timeouts (3) are findings. Anything else is a broken run.
[[ $status == 0 || $status == 2 || $status == 3 ]] || exit "$status"
results="$output/mutants.out"
# No mutant in the changed lines leaves no lists.
cat "$results/missed.txt" "$results/timeout.txt" 2>/dev/null | sort -u > "$output/lived.txt" || true
caught=$(grep -c . "$results/caught.txt" 2>/dev/null || true)
echo "${caught:-0} of $((${caught:-0} + $(grep -c . "$output/lived.txt" || true)))" > "$output/tally.txt"
