#!/usr/bin/env bash
# Prepare publishable tarballs for every @inbrowser package.
#
# This script intentionally stops before publishing. It builds, checks,
# smoke-tests, packs each package with `bun pm pack` so workspace deps are
# rewritten to semver, then prints the npm commands to run manually.
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="${1:-0.10.0}"
OUT_DIR=".release/v${VERSION}"

# Optional extra args select a subset of package dirs to pack. Each entry may
# be `packages/foo` (must match VERSION) or `packages/foo@x.y.z` for mixed bumps.
PARTIAL=0
if [[ "$#" -gt 1 ]]; then
  PARTIAL=1
  PACKAGES=("${@:2}")
else
  PACKAGES=(
    packages/model
    packages/resumable
    packages/workspace
    packages/node
    packages/relay
    packages/sandbox
    packages/agent
    packages/driver
  )
fi

echo "Preparing @inbrowser v${VERSION} tarballs"
echo

bun install --frozen-lockfile
bun run check
bun run build
bun run test
bun run --cwd site build-graph
bun run --cwd site build-chunk-index
bun run typecheck
bun run smoke
bun run --cwd packages/node conformance:diff -- --strict --validate-only > /dev/null

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

echo
echo "Packing packages into ${OUT_DIR}"
TARBALLS=()
UNPUBLISHED=()
TAGS=()
for spec in "${PACKAGES[@]}"; do
  if [[ "$spec" == *@* ]]; then
    package_dir="${spec%%@*}"
    expected_version="${spec#*@}"
  else
    package_dir="$spec"
    expected_version="$VERSION"
  fi
  pkg_name="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).name)' "${package_dir}/package.json")"
  pkg_version="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "${package_dir}/package.json")"
  if [[ "$pkg_version" != "$expected_version" ]]; then
    echo "ERROR: ${pkg_name} version is ${pkg_version}, expected ${expected_version}" >&2
    exit 1
  fi
  TAGS+=("$(basename "$package_dir")-v${pkg_version}")
  tarball_path="$(cd "$package_dir" && bun pm pack --destination "../../${OUT_DIR}" --quiet)"
  tarball="${OUT_DIR}/$(basename "$tarball_path")"
  # Verify bun pm pack rewrote every internal workspace: specifier.
  tar -xOzf "$tarball" package/package.json | node -e '
    const m = JSON.parse(require("fs").readFileSync(0, "utf8"));
    for (const k of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [dep, range] of Object.entries(m[k] || {})) {
        if (String(range).startsWith("workspace:")) {
          console.error(`ERROR: ${m.name}@${m.version} has unresolved ${k}.${dep}=${range}`);
          process.exit(1);
        }
      }
    }
  '
  TARBALLS+=("$tarball")
  if npm view "${pkg_name}@${pkg_version}" version --registry=https://registry.npmjs.org/ >/dev/null 2>&1; then
    echo "  ${tarball}  [already published on npm]"
  else
    echo "  ${tarball}  [ready to publish]"
    UNPUBLISHED+=("$tarball")
  fi
done

STAGE_DIR=""
if [[ "${#UNPUBLISHED[@]}" -gt 0 ]]; then
  # Stage unpublished tarballs under /tmp so npm does not record the caller's
  # local home/workspace path in the published packument's _resolved field.
  STAGE_ROOT="${RELEASE_STAGE_ROOT:-/tmp}"
  STAGE_DIR="$(mktemp -d "${STAGE_ROOT%/}/inbrowser-release-v${VERSION}.XXXXXX")"
  for tarball in "${UNPUBLISHED[@]}"; do
    cp "$tarball" "${STAGE_DIR}/$(basename "$tarball")"
  done
  echo
  echo "Staged publish copies in ${STAGE_DIR}"
fi

echo
echo "Manual publish commands (${#UNPUBLISHED[@]} unpublished of ${#TARBALLS[@]} total):"
if [[ "${#UNPUBLISHED[@]}" -eq 0 ]]; then
  echo "  (none — all packages at ${VERSION} are already published)"
else
  for tarball in "${UNPUBLISHED[@]}"; do
    echo "(cd ${STAGE_DIR} && npm publish ./$(basename "$tarball") --access public)"
  done
  echo "rm -rf ${STAGE_DIR}"
fi

if [[ "$PARTIAL" -eq 0 ]]; then
  TAGS=("v${VERSION}")
fi

echo
echo "After npm publish succeeds:"
for tag_name in "${TAGS[@]}"; do
  echo "git tag ${tag_name}"
done
echo "git push origin ${TAGS[*]}"
echo "Create the GitHub release from releases/v${VERSION}.md"
