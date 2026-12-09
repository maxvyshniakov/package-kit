#!/usr/bin/env bash
set -euo pipefail

mode="${1:-}"

wipe_workspace() {
  local cwd resolved_ws resolved_home
  cwd="$(pwd -P)"
  if [ -z "${GITHUB_WORKSPACE:-}" ]; then
    echo "::error::Refusing to wipe workspace: GITHUB_WORKSPACE is unset or empty (cwd: $cwd)" >&2
    exit 1
  fi
  resolved_ws="$(cd "$GITHUB_WORKSPACE" 2>/dev/null && pwd -P)" || {
    echo "::error::Refusing to wipe workspace: GITHUB_WORKSPACE '$GITHUB_WORKSPACE' cannot be resolved" >&2
    exit 1
  }
  if [ "$cwd" != "$resolved_ws" ]; then
    echo "::error::Refusing to wipe directory '$cwd' because it does not match GITHUB_WORKSPACE '$resolved_ws'" >&2
    exit 1
  fi
  if [ "$cwd" = "/" ]; then
    echo "::error::Refusing to wipe unsafe directory: $cwd" >&2
    exit 1
  fi
  if [ -n "${HOME:-}" ]; then
    resolved_home="$(cd "$HOME" 2>/dev/null && pwd -P)" || resolved_home="$HOME"
    if [ "$cwd" = "$HOME" ] || [ "$cwd" = "$resolved_home" ]; then
      echo "::error::Refusing to wipe unsafe directory: $cwd" >&2
      exit 1
    fi
  fi
  chmod -R u+w . 2>/dev/null || true
  find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
}

write_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "$1" >> "$GITHUB_OUTPUT"
  fi
}

case "$mode" in
  pre)
    if [ -e .git ]; then
      had_sparse=false
      if { git config --local --get-all core.sparseCheckout 2>/dev/null || true; git config --worktree --get-all core.sparseCheckout 2>/dev/null || true; } | grep -qiE '^(true|1|yes|on)$'; then
        had_sparse=true
      elif [ -e .git/info/sparse-checkout ]; then
        had_sparse=true
      elif git ls-files -v 2>/dev/null | awk '/^[Ss]/ { found=1 } END { exit !found }'; then
        had_sparse=true
      fi
      git config --local --unset-all core.sparseCheckout 2>/dev/null || true
      git config --worktree --unset-all core.sparseCheckout 2>/dev/null || true
      git config --local --unset-all core.sparseCheckoutCone 2>/dev/null || true
      git config --worktree --unset-all core.sparseCheckoutCone 2>/dev/null || true
      rm -f .git/info/sparse-checkout

      if [ "$had_sparse" = "true" ]; then
        echo "::warning::Detected stale sparse-checkout state in workspace; wiping workspace before checkout."
        wipe_workspace
      elif ! git status --porcelain >/dev/null 2>&1; then
        echo "::warning::git status failed in existing workspace; wiping workspace before checkout."
        wipe_workspace
      fi
    fi
    ;;

  post)
    outcome="${CHECKOUT_OUTCOME:-success}"
    require_file="${REQUIRE_FILE-package.json}"
    need_retry=false
    reason=""

    if [ "$outcome" != "success" ]; then
      need_retry=true
      reason="initial checkout concluded with '$outcome'"
    elif [ -n "$require_file" ] && [ ! -f "$require_file" ]; then
      need_retry=true
      reason="required file '$require_file' is missing after checkout"
    fi

    if [ "$need_retry" = "true" ]; then
      echo "::warning::Checkout verification failed ($reason); wiping workspace and retrying checkout once."
      wipe_workspace
      write_output "retry=true"
    else
      write_output "retry=false"
    fi
    ;;

  assert)
    require_file="${REQUIRE_FILE-package.json}"
    if [ -n "$require_file" ] && [ ! -f "$require_file" ]; then
      echo "::error::Required file '$require_file' is still missing after clean retry checkout." >&2
      exit 1
    fi
    ;;

  *)
    echo "Usage: heal.sh <pre|post|assert>" >&2
    exit 2
    ;;
esac
