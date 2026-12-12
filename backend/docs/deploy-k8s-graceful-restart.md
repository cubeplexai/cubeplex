# K8s Deployment — Graceful Restart

The CubePlex backend closes HTTP and SSE transports, then drains in-flight
CubeLoop runs on `SIGTERM` before exiting. Transport shutdown has a short,
separate deadline so an idle permanent stream cannot block agent draining.

## Probes

- `GET /health/live` → liveness. Always 200 while the process is up.
- `GET /health/ready` → readiness. 503 while draining.

## Recommended deployment fragment

The official Helm chart (`deploy/kubernetes/charts/cubeplex`) configures these
defaults out of the box via `backend.strategy` and `backend.gracefulDrain`:

```yaml
spec:
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      # Allows multiple older pods to stay Terminating in the background while
      # draining long-running runs without blocking subsequent upgrades.
      maxSurge: 5
  template:
    spec:
      # Agent drain (21600s / 6h) + preStop, transport shutdown, and teardown headroom (120s).
      terminationGracePeriodSeconds: 21720
      containers:
        - name: backend
          lifecycle:
            preStop:
              exec:
                command: ["sh", "-c", "sleep 5"]
          readinessProbe:
            httpGet: { path: /health/ready, port: 8000 }
            periodSeconds: 5
          livenessProbe:
            httpGet: { path: /health/live, port: 8000 }
            periodSeconds: 10
```

> **Helm upgrades:** Do not pass `--wait` to `helm upgrade` during routine
> releases — `--wait` blocks until old `Terminating` pods vanish. Instead, wait
> for the new ReplicaSet to become Ready (as `deploy/kubernetes/scripts/helm-install.sh`
> does).

## Tunables

`backend/config.yaml` (overridden by `backend.gracefulDrain` in the Helm chart):

| Key | Default | Notes |
|---|---|---|
| `api.transport_shutdown_timeout_seconds` | 10 | Hard cap for active HTTP and SSE connections before lifespan shutdown starts. |
| `lifecycle.graceful_drain_timeout_seconds` | 3600 (Helm chart: 21600) | Hard cap on drain wait before forced cancel. Match `terminationGracePeriodSeconds` minus headroom. |
| `lifecycle.stale_run_threshold_seconds` | 180 | Seconds without an event before bootstrap declares a `running` run stale and clears its active-run lock. Above the 120s execute-tool cap so a still-running command is not declared dead on refresh. |

Allow extra orchestrator headroom beyond the configured run drain so transport
shutdown and database, Redis, connector, and tracing cleanup can finish.

## Force-killing a slow drain

For an unscheduled exit:

```
kubectl delete pod <pod> --grace-period=0 --force
```

This skips drain. In-flight runs die mid-stream and surface to clients as
stale runs the next time the user opens the conversation.
