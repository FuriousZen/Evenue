# Test environment

Every number in perf/results/ and in the README was produced on this machine,
on 2026-08-08. Recorded here so the results can be read in context rather than
taken as absolutes.

| | |
|---|---|
| Host | Linux dev container, Debian GNU/Linux 12 (bookworm) |
| Architecture | `aarch64` |
| Kernel | `6.12.76-linuxkit` |
| CPUs visible | 15 |
| RAM | 7.7Gi total, 4.4Gi available at test time |
| Node.js | `v22.23.2` |
| npm | `10.9.8` |
| MongoDB | `v8.0.4` (standalone, single mongod, `--wiredTigerCacheSizeGB 1`) |
| k6 | `k6 v2.1.0 (commit/83a87a41e2, go1.26.4, linux/arm64)` |
| kubeconform | `v0.8.0` |
| hadolint | `2.15.1` |
| yamllint | `yamllint 1.38.0` |

## Topology used for the load tests — READ THIS

The k6 spike and soak runs targeted **one Node.js process on 127.0.0.1
talking to one local mongod on the same host**.

That is **NOT** the topology the resume describes. Specifically it has:

* **no Kubernetes** — no kubelet, no Service, no kube-proxy
* **no load balancer** — one process, not N replicas behind a ClusterIP
* **no horizontal pod autoscaling** — nothing scaled during the run
* **no network** between client and server — loopback only, so real network
  latency, TLS termination and ingress overhead are all absent
* **no resource limits** — the process could use all 15 cores, whereas
  the Kubernetes manifest caps a replica at 1000m CPU

The measured latencies are therefore a **lower bound** on what a real
deployment would produce. They demonstrate that the application and its
indexes are not the bottleneck at 500 concurrent users; they do NOT
demonstrate that a Kubernetes deployment sustains 500 concurrent users, and
this repository contains no evidence for that claim.

## Docker and Kubernetes

No Docker daemon and no Kubernetes cluster were available. Consequently:

* No image was ever built. The three Dockerfiles are hadolint-clean and
  reviewed against the official documentation, and nothing more.
* No manifest was ever applied. `infra/k8s/evenue.yaml` passes
  `kubeconform -strict` against the real Kubernetes JSON schemas for 1.34,
  1.35 and 1.36, which validates structure and field names — not scheduling,
  not probe behaviour, not autoscaling.
