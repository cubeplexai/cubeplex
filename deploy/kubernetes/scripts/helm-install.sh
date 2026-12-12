#!/usr/bin/env bash
# Install / upgrade the cubeplex release on the current kubectl context.
#
# Prerequisites:
#   - values.local.yaml exists alongside the chart (gitignored).
#   - kubectl context points at the target cluster.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
CHART="$ROOT/deploy/kubernetes/charts/cubeplex"
NAMESPACE="${NAMESPACE:-cubeplex}"
RELEASE="${RELEASE:-cubeplex}"
WAIT_TIMEOUT="${WAIT_TIMEOUT:-600}"
KUBE_CONTEXT="${KUBE_CONTEXT:-}"

HELM_CTX_ARGS=()
KUBECTL_CTX_ARGS=()
if [[ -n "$KUBE_CONTEXT" ]]; then
  HELM_CTX_ARGS=(--kube-context "$KUBE_CONTEXT")
  KUBECTL_CTX_ARGS=(--context "$KUBE_CONTEXT")
fi

if [[ ! -f "$CHART/values.local.yaml" ]]; then
  echo "ERROR: $CHART/values.local.yaml not found." >&2
  echo "       Copy values.local.yaml.example and fill in secrets." >&2
  exit 1
fi

if [[ -d "$CHART/vendor/opensandbox" ]]; then
  echo "==> helm dependency update"
  # The vendored OpenSandbox umbrella depends on sibling charts (base,
  # controller, server, and the optional ingress/node-agent/fast-sandbox
  # charts). Build those deps first — otherwise the top-level update packages
  # an empty opensandbox subchart and the controller/server never deploy.
  helm dependency update "$CHART/vendor/opensandbox"
  helm dependency update "$CHART"
fi

VALUES_ARGS=(--values "$CHART/values.yaml" --values "$CHART/values.local.yaml")

# egress.enabled deploys a webhook whose serving cert must be EC (SECP256R1) —
# the chart's own cert-generation helper (Helm/Sprig's genCA, RSA-only) cannot
# produce that, and the webhook crashes on an RSA cert with no self-heal (see
# gen-egress-certs.sh's header comment for the full story). Render just the
# egress Secret template to ask Helm itself whether egress is effectively
# enabled (accounts for values.yaml defaults + values.local.yaml overrides,
# unlike grepping the raw YAML), and if so, mint the correct certs *before*
# the chart ever gets a chance to mint the broken ones. Idempotent — skips
# straight through on a rerun if the certs already exist.
EGRESS_ENABLED="$(helm template "$RELEASE" "$CHART" "${VALUES_ARGS[@]}" \
  --show-only templates/egress-secrets.yaml 2>/dev/null | grep -c '^kind: Secret' || true)"
if [[ "${EGRESS_ENABLED:-0}" -gt 0 ]]; then
  echo "==> egress.enabled: true — ensuring EC certs exist before install"
  NAMESPACE="$NAMESPACE" RELEASE="$RELEASE" \
    "$ROOT/deploy/kubernetes/scripts/gen-egress-certs.sh"
fi

# Wait for a Deployment's *newest* ReplicaSet to become Ready, without waiting
# for older Terminating pods (which may drain in-flight agent runs for hours).
wait_for_deployment_new_rs() {
  local deploy="$1"
  local deadline=$((SECONDS + WAIT_TIMEOUT))
  echo "==> Waiting for new ReplicaSet of deployment/$deploy (timeout ${WAIT_TIMEOUT}s)"
  while (( SECONDS < deadline )); do
    local desired gen obs_gen rev
    desired="$(kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get deployment "$deploy" \
      -o jsonpath='{.spec.replicas}')"
    desired="${desired:-1}"
    if [[ "$desired" == "0" ]]; then
      echo "    deployment/$deploy scaled to 0; skipping Ready check"
      return 0
    fi
    gen="$(kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get deployment "$deploy" \
      -o jsonpath='{.metadata.generation}')"
    obs_gen="$(kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get deployment "$deploy" \
      -o jsonpath='{.status.observedGeneration}')"
    rev="$(kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get deployment "$deploy" \
      -o jsonpath='{.metadata.annotations.deployment\.kubernetes\.io/revision}')"

    if [[ -n "$gen" && "$gen" == "$obs_gen" && -n "$rev" ]]; then
      local rs_status ready avail
      rs_status="$(kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get rs \
        -l "app.kubernetes.io/instance=$RELEASE" \
        -o jsonpath="{range .items[?(@.metadata.ownerReferences[0].name=='$deploy')]}{.metadata.annotations.deployment\.kubernetes\.io/revision} {.status.readyReplicas} {.status.availableReplicas}{'\n'}{end}" \
        | awk -v r="$rev" '$1 == r { print ($2 == "" ? 0 : $2), ($3 == "" ? 0 : $3); exit }')"
      if [[ -n "$rs_status" ]]; then
        read -r ready avail <<< "$rs_status"
        if (( ready >= desired && avail >= desired )); then
          echo "    deployment/$deploy rev $rev Ready ($ready/$desired)"
          return 0
        fi
      fi
    fi
    sleep 2
  done

  echo "ERROR: Timed out waiting for new ReplicaSet of deployment/$deploy to become Ready." >&2
  kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get pods -l "app.kubernetes.io/instance=$RELEASE" >&2
  return 1
}

echo "==> helm upgrade --install $RELEASE -n $NAMESPACE"
# Intentionally omit --wait: Helm's --wait blocks until old Terminating backend
# pods vanish, which would hang for hours while long-running agent runs drain.
helm upgrade --install "$RELEASE" "$CHART" \
  "${HELM_CTX_ARGS[@]}" \
  --namespace "$NAMESPACE" \
  --create-namespace \
  "${VALUES_ARGS[@]}"

# Wait for bundled StatefulSets (postgres, redis, rustfs, tempo, ...) if present.
while IFS= read -r sts; do
  [[ -n "$sts" ]] || continue
  echo "==> Waiting for $sts"
  kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" rollout status "$sts" \
    --timeout="${WAIT_TIMEOUT}s"
done < <(kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get statefulset \
  -l "app.kubernetes.io/instance=$RELEASE" -o name 2>/dev/null || true)

# Wait for every release Deployment's new ReplicaSet to become Ready.
while IFS= read -r deploy_name; do
  [[ -n "$deploy_name" ]] || continue
  wait_for_deployment_new_rs "${deploy_name#deployment.apps/}"
done < <(kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get deployment \
  -l "app.kubernetes.io/instance=$RELEASE" -o name 2>/dev/null || true)

echo
echo "==> Pods:"
kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get pods

DRAINING="$(kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get pods \
  -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component=backend" \
  --no-headers 2>/dev/null | awk '$3 == "Terminating" { print $1 }' || true)"
if [[ -n "$DRAINING" ]]; then
  echo
  echo "==> Draining old backend pod(s) in background (new traffic is already on the new pod):"
  echo "$DRAINING" | sed 's/^/    /'
fi

echo
echo "==> Ingress:"
kubectl "${KUBECTL_CTX_ARGS[@]}" -n "$NAMESPACE" get ingress
