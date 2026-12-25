#!/usr/bin/env bash
# Checks scripts/rust-mutants.sh and scripts/merge-rust-mutants.sh with a fake cargo, so no build
# is involved.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() { echo "FAIL $*" >&2; exit 1; }
repo="$work/repo"
mkdir -p "$repo/scripts" "$repo/crates/a/src/nested" "$repo/crates/a/tests" "$repo/src" "$work/bin"
cp scripts/rust-mutants.sh "$repo/scripts/"
printf 'fn a() {}\n' | tee "$repo/crates/a/src/a.rs" "$repo/crates/a/src/nested/n.rs" "$repo/crates/a/tests/t.rs" >/dev/null
printf 'a\n' > "$repo/src/a.js"
cat > "$work/bin/cargo" <<'CARGO'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
if [[ " $* " == *' --list '* ]]; then seq "$MUTANTS"; exit "${LIST_STATUS:-0}"; fi
env | grep '_RUNNER=' > "$CALLS.$1.runner" || true
echo "${NEXTEST_PROFILE:-}" > "$CALLS.$1.profile"
if [[ $1 == nextest ]]; then exit "${BASELINE:-0}"; fi
while [[ $# -gt 0 ]]; do [[ $1 == --output ]] && out=$2; shift; done
mkdir -p "$out/mutants.out"
printf 'a.rs:2: one\na.rs:3: two\n' > "$out/mutants.out/caught.txt"
[[ $STATUS != 2 ]] || printf 'a.rs:1: lived\n' > "$out/mutants.out/missed.txt"
[[ $STATUS != 3 ]] || printf 'a.rs:4: slow\n' > "$out/mutants.out/timeout.txt"
exit "$STATUS"
CARGO
chmod +x "$work/bin/cargo"
git -C "$repo" init -q -b main
commit() { git -C "$repo" add -A; git -C "$repo" -c user.name=t -c user.email=t@example.com commit -q -m "test: $1"; }
printf 'build\n' > "$repo/.gitignore"
commit base
git -C "$repo" switch -q -c change
# mutants <expected exit code> <exit code of cargo> [environment...], and the part in $part
part=
mutants() {
  local want=$1 status=0
  export STATUS=$2
  shift 2
  : > "$work/calls"
  (cd "$repo" && env -u CI PATH="$work/bin:$PATH" CALLS="$work/calls" "$@" scripts/rust-mutants.sh main ${part:+"$part"}) > "$work/output" 2>&1 || status=$?
  [[ $status == "$want" ]] || { cat "$work/output" >&2; fail "exit $status, wanted $want"; }
}
out="$repo/build/rust-mutants"

# Files of other languages and tests are not for cargo-mutants.
printf 'b\n' >> "$repo/src/a.js"
printf 'fn b() {}\n' >> "$repo/crates/a/tests/t.rs"
commit other
mutants 0 0
grep -q 'No Rust changes' "$work/output" || fail 'no message without changes'
[[ ! -s $work/calls ]] || fail 'cargo ran with nothing to mutate'
part=parts mutants 0 0
[[ $(<"$work/output") == '[]' ]] || fail 'a part with nothing to mutate'

printf 'fn b() {}\n' | tee -a "$repo/crates/a/src/a.rs" "$repo/crates/a/src/nested/n.rs" >/dev/null
commit rust
mutants 0 0
grep -q 'a/crates/a/src/a.rs' "$out/changes.diff" || fail 'a changed file is missing'
grep -q 'a/crates/a/src/nested/n.rs' "$out/changes.diff" || fail 'a nested file is missing'
grep -Eq 'tests/t.rs|a.js' "$out/changes.diff" && fail 'another file in the diff'
grep -Fq -- '--in-diff build/rust-mutants/changes.diff' "$work/calls" || fail 'no --in-diff'
grep -Fq -- '--in-place' "$work/calls" && fail 'in place outside CI'
# The unchanged code runs first, with the tests, settings and limits of each mutant.
[[ $(head -1 "$work/calls") == 'nextest run --cargo-profile mutants --workspace --locked' ]] || fail 'the unchanged code is not tested first'
for file in runner profile; do
  cmp -s "$work/calls.nextest.$file" "$work/calls.mutants.$file" || fail "the unchanged code has another $file"
done
grep -Fqx "[profile.$(<"$work/calls.mutants.profile")]" .config/nextest.toml || fail 'the nextest profile does not exist'
grep -Fqx '[profile.mutants]' Cargo.toml || fail 'the build profile does not exist'
[[ $(<"$out/tally.txt") == '2 of 2' && ! -s $out/lived.txt ]] || fail 'wrong result when all are caught'
if command -v prlimit >/dev/null; then
  grep -q 'prlimit --as=2147483648$' "$work/calls.mutants.runner" || fail 'tests run without a memory limit'
fi

# What lived is a finding, not a failure.
mutants 0 2
[[ $(<"$out/tally.txt") == '2 of 3' && $(<"$out/lived.txt") == 'a.rs:1: lived' ]] || fail 'a missed mutant is not listed'
mutants 0 3 CI=true MUTANTS_OUTPUT=build/other
[[ $(<"$repo/build/other/lived.txt") == 'a.rs:4: slow' ]] || fail 'a timeout is not listed'
grep -Fq -- '--in-place' "$work/calls" || fail 'not in place in CI'
# Old results do not stay.
mutants 0 0
[[ ! -s $out/lived.txt ]] || fail 'an old result stayed'
mutants 1 1
[[ ! -e $out/tally.txt ]] || fail 'a broken run has a result'
# Tests that fail without a change would catch every mutant.
mutants 100 0 BASELINE=100
grep -q '^mutants' "$work/calls" && fail 'mutated code whose tests fail'
[[ ! -e $out/tally.txt ]] || fail 'failing tests have a result'

# Many mutants run in parts.
part=1/3 mutants 0 0
grep -Fq -- '--shard 1/3' "$work/calls" || fail 'not only the part'
parts() {
  part=parts mutants 0 0 MUTANTS="$1"
  [[ $(<"$work/output") == "$2" ]] || fail "the parts of $1 mutants: $(<"$work/output")"
}
parts 0 '[]'
part=parts mutants 101 0 MUTANTS=0 LIST_STATUS=101
grep -Fq '[' "$work/output" && fail 'a failed list counts as no mutants'
parts 150 '["0/1"]'
parts 301 '["0/3","1/3","2/3"]'
parts 1200 '["0/8","1/8","2/8","3/8","4/8","5/8","6/8","7/8"]'
# A large change gets a sample from all files.
parts 1201 '["0/9","1/9","2/9","3/9","4/9","5/9","6/9","7/9"]'
parts 3000 '["0/20","2/20","5/20","7/20","10/20","12/20","15/20","17/20"]'

mkdir -p "$work"/results/{0,2}
echo '2 of 3' > "$work/results/0/tally.txt"
echo 'a.rs:1: lived' > "$work/results/0/lived.txt"
echo '4 of 4' > "$work/results/2/tally.txt"
: > "$work/results/2/lived.txt"
scripts/merge-rust-mutants.sh "$work/results" '["0/3","1/3","2/3"]' "$work/merged"
[[ $(<"$work/merged/tally.txt") == '6 of 7' ]] || fail 'the parts do not add up'
[[ $(<"$work/merged/lived.txt") == $'a.rs:1: lived\nPart 1/3 has no results. Run its job again.' ]] || fail 'a lost part is not listed'
scripts/merge-rust-mutants.sh "$work/results" '["0/9"]' "$work/merged"
[[ $(<"$work/merged/lived.txt") == $'a.rs:1: lived\nOnly 1 of 9 parts ran, because the change is large.' ]] || fail 'a sample is not named'
scripts/merge-rust-mutants.sh "$work/none" '[]' "$work/merged"
[[ $(<"$work/merged/tally.txt") == '0 of 0' && ! -s $work/merged/lived.txt ]] || fail 'results without parts'
echo 'PASS Rust mutation scripts'
