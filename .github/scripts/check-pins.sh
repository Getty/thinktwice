#!/bin/sh
# The pins that move together (CLAUDE.md, skill getty-bun-install "Bumping Bun"):
#   - package.json gettyBun is valid against agent-bun-runtime's requirement.schema.json at
#     the pinned tag (the copy skilletor renders into the skill getty-bun-integration; pass
#     another path as $1);
#   - package.json @getty/agent-bun-runtime: an exact version, equal to the ref of the
#     source agent-bun-runtime in .claude/skilletor.json without its "v", and the version
#     bun install put into node_modules;
#   - gettyBun.bunVersion equal to vars.bun_version of .claude/skilletor.json and to the
#     "# version" line of bootstrap/getty-bun.sh.
# Run from the repository root after `bun install` and `skilletor sync --scope project`;
# needs jq. Exit 1 names every mismatch.
set -u

schema=${1:-.claude/skills/getty-bun-integration/assets/requirement.schema.json}

fail=0
problem() { printf 'check-pins: %s\n' "$*" >&2; fail=1; }

# gettyBun against the schema. jq has no JSON Schema validator, so this program implements
# the keywords the contract-1 schema uses and fails on any other one, so that a schema with
# more rules at a later tag cannot pass unchecked. "^" and "$" of a pattern become \A and \z:
# in jq's regex "$" also matches before a final newline.
# shellcheck disable=SC2016 # jq program: its $names are jq variables
SCHEMA_JQ='
def kind: if type == "number" and . == floor then "integer" else type end;
def is_type($t): kind as $k | $k == $t or ($t == "number" and $k == "integer");
def validate($s; $p):
  . as $v
  | ($s | keys_unsorted - ["$schema", "title", "description", "type", "additionalProperties",
       "required", "properties", "const", "pattern", "items", "enum", "minItems", "uniqueItems"]) as $unknown
  | if ($unknown | length) > 0 then "\($p): schema keyword(s) \($unknown | join(", ")) not implemented in check-pins.sh"
    else
      (if $s | has("type") then (if $v | is_type($s.type) then empty else "\($p): \($v | tojson) is not of type \($s.type)" end) else empty end),
      (if $s | has("const") then (if $v == $s.const then empty else "\($p): \($v | tojson) is not \($s.const | tojson)" end) else empty end),
      (if $s | has("enum") then (if any($s.enum[]; . == $v) then empty else "\($p): \($v | tojson) is not one of \($s.enum | tojson)" end) else empty end),
      (if ($s | has("pattern")) and ($v | type) == "string"
       then ($s.pattern | sub("^\\^"; "\\A") | sub("\\$$"; "\\z")) as $re
            | (if $v | test($re) then empty else "\($p): \($v | tojson) does not match \($s.pattern)" end)
       else empty end),
      (if ($v | type) == "object" then
         (($s.required // [])[] | select(. as $r | $v | has($r) | not) | "\($p): \(.) is missing"),
         (if $s.additionalProperties == false
          then ($v | keys_unsorted[]) | select(. as $k | $s.properties // {} | has($k) | not) | "\($p).\(.): not allowed"
          else empty end),
         (($s.properties // {}) | to_entries[] | select(.key as $k | $v | has($k))
          | . as $e | $v[$e.key] | validate($e.value; "\($p).\($e.key)"))
       else empty end),
      (if ($v | type) == "array" then
         (if $s | has("minItems") then (if ($v | length) >= $s.minItems then empty else "\($p): fewer than \($s.minItems) item(s)" end) else empty end),
         (if $s.uniqueItems == true then (if ($v | unique | length) == ($v | length) then empty else "\($p): items are not unique" end) else empty end),
         (if $s | has("items") then (range($v | length) as $i | $v[$i] | validate($s.items; "\($p)[\($i)]")) else empty end)
       else empty end)
    end;
.[0] as $pkg | .[1] as $schema
| if $pkg | has("gettyBun") then $pkg.gettyBun | validate($schema; "gettyBun") else "gettyBun is missing" end
'
if [ -f "$schema" ]; then
  if ! errors=$(jq -rs "$SCHEMA_JQ" package.json "$schema"); then
    problem "could not check package.json gettyBun against $schema"
  elif [ -n "$errors" ]; then
    printf '%s\n' "$errors" | while IFS= read -r line; do printf 'check-pins: package.json %s\n' "$line" >&2; done
    fail=1
  fi
else
  problem "$schema is missing: run skilletor sync --scope project first"
fi

ref=$(jq -r '.sources["agent-bun-runtime"].ref // empty' .claude/skilletor.json)
sdk=$(jq -r '.devDependencies["@getty/agent-bun-runtime"] // .dependencies["@getty/agent-bun-runtime"] // empty' package.json)
bun_pin=$(jq -r '.gettyBun.bunVersion // empty' package.json)
bun_var=$(jq -r '.vars.bun_version // empty' .claude/skilletor.json)
bun_starter=$(sed -n 's/^# version //p' bootstrap/getty-bun.sh)

semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'

if ! printf '%s\n' "$ref" | grep -Eq "^v${semver#^}"; then
  problem ".claude/skilletor.json: agent-bun-runtime ref '$ref' is not a release tag vX.Y.Z"
fi
if ! printf '%s\n' "$sdk" | grep -Eq "$semver"; then
  problem "package.json: @getty/agent-bun-runtime '$sdk' is not an exact version"
elif [ "$sdk" != "${ref#v}" ]; then
  problem "package.json: @getty/agent-bun-runtime $sdk, but .claude/skilletor.json ref is $ref"
fi
if [ -f node_modules/@getty/agent-bun-runtime/package.json ]; then
  installed=$(jq -r .version node_modules/@getty/agent-bun-runtime/package.json)
  [ "$installed" = "$sdk" ] || problem "node_modules has @getty/agent-bun-runtime $installed, package.json pins $sdk"
else
  problem "node_modules/@getty/agent-bun-runtime is missing: run bun install first"
fi

[ "$bun_pin" = "$bun_var" ] || problem "package.json gettyBun.bunVersion '$bun_pin', .claude/skilletor.json vars.bun_version '$bun_var'"
[ "$bun_pin" = "$bun_starter" ] || problem "package.json gettyBun.bunVersion '$bun_pin', bootstrap/getty-bun.sh '# version $bun_starter'"

if [ "$fail" = 0 ]; then
  printf 'check-pins: gettyBun valid against %s; SDK %s = ref %s; Bun %s in package.json, skilletor.json and the starter\n' "$schema" "$sdk" "$ref" "$bun_pin"
fi
exit "$fail"
