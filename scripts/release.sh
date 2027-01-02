#!/usr/bin/env bash
# ─── Release Script ───────────────────────────────────────────────────
# Usage:  bash scripts/release.sh v1.2.3 [--dry-run]
#
# Bumps the version, creates a git commit + tag, and does not push. The version argument must be full semver and start with 'v' (e.g., v0.2.0).
#
# What it does:
#   1. Validates the version string
#   2. Makes every check. --dry-run makes the same ones and then stops
#   3. Updates "version" in package.json and package-lock.json and commits that as
#      "v<VERSION>", unless both have that version already
#   4. Tags as "v<VERSION>"
#   5. Prints push instructions (does NOT push automatically)
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Usage: bash scripts/release.sh v<VERSION> [--dry-run]"
  echo "Example: bash scripts/release.sh v1.2.0 --dry-run"
  exit 1
fi

TAG="$1"
DRY_RUN="${2:-}"

if [[ -n "$DRY_RUN" && "$DRY_RUN" != "--dry-run" ]]; then
  echo "Error: Unknown option: $DRY_RUN"
  echo "Usage: bash scripts/release.sh v<VERSION> [--dry-run]"
  exit 1
fi

# ── Validate ──────────────────────────────────────────────────────────

if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: Version must match v<MAJOR>.<MINOR>.<PATCH>"
  echo "  Example: v0.2.0"
  exit 1
fi

VERSION="${TAG#v}"  # strip leading 'v'

# Ensure we're in the repo root (where package.json lives)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# Check for clean working tree
if ! git diff --quiet HEAD 2>/dev/null; then
  echo "Error: Working tree has uncommitted changes. Commit or stash first."
  exit 1
fi

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$CURRENT_BRANCH" != "main" ]]; then
  echo "Error: Releases must be created from 'main' (current: $CURRENT_BRANCH)."
  exit 1
fi

if git remote get-url origin >/dev/null 2>&1; then
  echo "[release] Fetching origin to verify main is in sync ..."
  git fetch --tags origin main >/dev/null 2>&1 || {
    echo "Error: Could not fetch origin/main. Check network access and retry."
    exit 1
  }

  LOCAL_HEAD="$(git rev-parse HEAD)"
  REMOTE_MAIN="$(git rev-parse origin/main)"
  if [[ "$LOCAL_HEAD" != "$REMOTE_MAIN" ]]; then
    echo "Error: Local main is not aligned with origin/main."
    echo "  Local : $LOCAL_HEAD"
    echo "  Remote: $REMOTE_MAIN"
    echo "  Pull/rebase first, then create the release tag from the exact main tip you want to publish."
    exit 1
  fi
fi

CURRENT_VERSION="$(node -p "require('./package.json').version")"
# The lock file has it twice.
VERSIONS="$(node -p "const lock = require('./package-lock.json'); [...new Set([require('./package.json').version, lock.version, lock.packages[''].version])].join(' ')")"

echo "[release] Current package.json version: $CURRENT_VERSION"
echo "[release] Target version: $VERSION"

if [[ "$VERSIONS" == "$VERSION" ]]; then
  echo "[release] package.json and package-lock.json already have this version, so this commit gets the tag."
fi

if [[ "$DRY_RUN" == "--dry-run" ]]; then
  echo "[release] Dry run mode enabled."
fi

# ── Pre-release checks ────────────────────────────────────────────────

# Ensure CHANGELOG.md has an entry for this version
if ! grep -q "\[$VERSION\]" CHANGELOG.md; then
  echo "Error: CHANGELOG.md has no entry for [$VERSION]."
  echo "  Add a section like: ## [$VERSION] - $(date +%Y-%m-%d)"
  exit 1
fi

# Version monotonicity: new version must be >= current
LATEST_TAG="$(git tag -l 'v*' --sort=-v:refname | head -1 || true)"
if [[ -n "$LATEST_TAG" ]]; then
  LATEST_VERSION="${LATEST_TAG#v}"
  HIGHER="$(printf '%s\n%s' "$LATEST_VERSION" "$VERSION" | sort -V | tail -1)"
  if [[ "$HIGHER" != "$VERSION" && "$LATEST_VERSION" != "$VERSION" ]]; then
    echo "Error: Target version $VERSION is older than latest tag $LATEST_TAG."
    exit 1
  fi
fi

if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null 2>&1; then
  echo "Error: Tag $TAG already exists locally."
  exit 1
fi
# Anchor the tag match: `grep -q "$TAG"` alone treated v0.7 as a prefix of
# v0.70.0 and falsely blocked legitimate releases (and allowed an attacker-
# created `v0.7-malicious` to block real v0.7). The remote-ref path is the
# canonical reference for published tags.
if git ls-remote --tags origin "refs/tags/$TAG" | grep -Eq "\srefs/tags/${TAG}\$"; then
  echo "Error: Tag $TAG already exists on origin. Published release tags are immutable."
  echo "  Create a new semver tag instead of moving an existing release tag."
  exit 1
fi

# ── Bump ──────────────────────────────────────────────────────────────

echo "[release] Preparing release $TAG ..."
echo "[release] Tip: run npm run verify before tagging, and npm run desktop:smoke if you packaged the mac app locally."
echo "[release] GitHub Actions will build and attest the published helper from the verified release commit."

# Use node to safely update package.json without mangling formatting
if [[ "$VERSIONS" != "$VERSION" ]]; then
  if [[ "$DRY_RUN" == "--dry-run" ]]; then
    echo "[release] Would bump package.json and package-lock.json to $VERSION."
  else
    echo "[release] Bumping package.json and package-lock.json to $VERSION ..."
    node -e "
      const fs = require('fs');
      for (const file of ['package.json', 'package-lock.json']) {
        const json = JSON.parse(fs.readFileSync(file, 'utf8'));
        json.version = '$VERSION';
        if (json.packages) json.packages[''].version = '$VERSION';
        fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
      }
    "
  fi
fi

# ── Commit + Tag ──────────────────────────────────────────────────────

if [[ "$DRY_RUN" == "--dry-run" ]]; then
  if [[ "$VERSIONS" != "$VERSION" ]]; then
    echo "[release] Would run: git add package.json package-lock.json"
    echo "[release] Would run: git commit -m '$TAG'"
  fi
  echo "[release] Would run: git tag -a '$TAG' -m 'Release $TAG'"
else
  if [[ "$VERSIONS" != "$VERSION" ]]; then
    git add package.json package-lock.json
    git commit -m "$TAG"
  fi
  git tag -a "$TAG" -m "Release $TAG"
fi

echo ""
if [[ "$DRY_RUN" == "--dry-run" ]]; then
  echo "[release] Dry run complete for: $TAG"
else
  echo "[release] Created the tag $TAG on $(git rev-parse --short HEAD)"
fi
echo ""
echo "  To push:  git push origin main refs/tags/$TAG"
echo "  Release CI will accept only a full semver tag at the exact origin/main tip."
echo "  CI builds one unsigned helper + freshness receipt from that commit,"
echo "  uses it for every desktop package, and signs GitHub/Sigstore provenance."
echo "  Do not force-move a published release tag."
echo "  If release automation needs follow-up fixes, commit them to main and ship them in the next version."
echo ""
