[Русский](README.md) · [English](README.en.md)

# Remnacust Node

The Remnacust agent receives panel configuration, manages Xray and reports statistics. Quota, speed, host and device extensions require a compatible Remnacust Core.

## Current components

| Component | Version |
| --- | --- |
| Installer | [1.2.178](https://github.com/lottman/Remnacust-installer/releases/tag/v1.2.178) |
| Panel and subscription page | [1.1.7.135](https://github.com/lottman/Remnacust-panel/releases/tag/v1.1.7.135) |
| Node | [1.1.41](https://github.com/lottman/Remnacust-node/releases/tag/v1.1.41), based on Remnawave Node 3.4.6 |
| Core | [1.1.22](https://github.com/lottman/Remnacust-core/releases/tag/v1.1.22), Xray v26.11.9 |

The agent and core have independent versions. Updating the panel does not update remote nodes. The current branch may contain unreleased changes.

## VPS installation

Installer 1.2.173 supports **Ubuntu 22.04/24.04/26.04 LTS and Debian 12/13**, Linux **amd64/arm64**.

The starting baseline is **1 CPU and 1 GiB RAM**, without a guaranteed user count, connection count or throughput. Resource use depends on transport, rules, encryption and load. VPS deployments use ready Docker images; Node.js and Go are not needed on the host.

Create a node in the panel and obtain its connection key:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/lottman/Remnacust-installer/main/Install.sh)
```

The command downloads the latest stable installer. In the menu, choose **Установить ноду и Xray** (Install the node and Xray). Press Enter at the version prompt to select Latest; `--version` is only needed to pin a specific release.

Enter the key and API port (default `2222`); the panel setting must match. For client traffic, separately assign a profile, enable an inbound, allow it for a squad and create a host with the required address and port.

The API uses HTTPS with mTLS and JWT. Restrict API access separately from client ports; keep TLS verification enabled. The `--panel-ip` option restricts **all inbound ports and ICMP to the panel address, except SSH**: direct clients and CDNs using other IPs are also blocked. `NET_ADMIN` is an additional container capability for network operations; select it according to your deployment.

## Persistent files and state

```text
/opt/remnacust/node/.env
/opt/remnacust/node/docker-compose.yml
/opt/remnacust/FILES.txt
/opt/remnacust/backups/
/opt/remnacust/logs/
```

`FILES.txt` lists active paths. Preserve `SECRET_KEY`, the entire `.env`, Compose, certificates and private state. Do not publish keys or the contents of internal directories.

| Host directory beside Compose | Container directory |
| --- | --- |
| `run/` | `/var/lib/remnacust/run` |
| `state/host-policy/` | `/var/lib/remnanode` |
| `state/core-manager/` | `/var/lib/remnawave/core-manager` |

The installer configures these persistent mounts. For an older manual container without mounts, stop it and preserve all three private directories **before recreating it**, for example with `docker cp -a`, retaining ownership and permissions. Empty mounts hide existing checkpoints and journals. Do not delete issued quota state to force startup or a downgrade.

Changing `.env` requires recreation: a regular restart does not reload variables. After ensuring state is preserved and mounts are correct:

```bash
cd /opt/remnacust/node
docker compose config --quiet
docker compose up -d --no-build --pull never
```

## Updates and diagnostics

```bash
sudo remnacust upgrade-node
sudo remnacust manage-node
sudo remnacust status --component node
sudo remnacust logs --component node
sudo remnacust restart --component node
```

`upgrade-node` updates the agent image with its bundled Core. A separately selected managed core may remain pinned: check the actual active version and mode through node management. Updating or selecting Core is a separate operation that checks compatibility with persisted policies.

Compatible runtime profile changes can preserve connections; changing a listener, port, transport or process can interrupt them. Plan maintenance without assuming updates preserve all sessions.

For problems, check the API address, port, key, TLS and firewall, then Core, inbound, host, squad and subscription. An online API status does not prove the client path through a CDN works. [Installer guide](https://github.com/lottman/Remnacust-installer/blob/main/installer/README.md).

### First start after migration — changes in the current checkout

The authenticated health API can respond while the core is still awaiting its first configuration. Temporary HTTP 503 from core statistics and user mutations means the request was not executed and must be retried after synchronization. It never acknowledges empty counters or user removal. The panel checks health independently and delivers configuration with the current credentials, authorization and quotas. User membership becomes synchronized after the private core API is ready; a failed start cannot leave membership marked synchronized. Persisted journals and administrative pause remain intact.

## Offline operation and compatibility

A running Core can serve traffic without the panel within existing rights and persisted policies. Access expiry still applies; local credit is limited by remaining grants for applicable USER/HOST/TAG quotas and their period deadlines. A calendar reset does not issue fresh credit without the panel.

A day of offline operation requires enough validity time and local credit for expected traffic and recovery. Restart also requires compatible versions and persisted configuration, credentials and journals. This is not an unconditional 24-hour guarantee for every older installation. [Offline operation requirements](https://github.com/lottman/Remnacust-panel/blob/main/docs/NODE-AUTONOMY.md).

Ordinary Remnawave Node/Xray support standard configurations within their capabilities; they do not automatically gain Remnacust quota, device or recovery extensions. Do not bypass policy checks to install an older core. Xera HTTP (`network: "xera-http"`) requires compatible clients and servers; standard XHTTP is a separate transport. [Compatibility](docs/NODE-COMPATIBILITY.md) · [Limit scopes](https://github.com/lottman/Remnacust-panel/blob/main/docs/HOST-LIMITS.md).

## Node 1.1.41 / Core 1.1.22

The node reports its assigned IPv4 and IPv6 addresses. Panel 1.1.7.135 adds newly discovered addresses every 30 minutes; a manual rescan also removes disappeared automatically discovered addresses. Manual addresses and disabled connections are preserved. Rescanning uses the authenticated API and remains available while Xray is stopped.

[Node 1.1.41 changes](docs/releases/1.1.41.md).

## Node 1.1.37 / Core 1.1.22

Management calls to Core use a 15-second deadline and RPC cancellation. Configuration changes, user mutations and statistics reads that reset counters cannot overlap. A busy Core returns temporary unavailability; retry after synchronization. Core 1.1.22 also honors cancellation of legacy gRPC user and statistics operations after waiting. Cancellation or timeout does not roll back changes Core has already applied: check the actual state before retrying. The management request format is preserved.

Adaptive Xera HTTP offers Balanced (balanced), Low latency (low-latency) and Unstable network (unstable-network). They adjust concurrency using measured HTTP responses, data transfer and request waiting. When adaptive is present, all three fields are required: mode, minStreams and maxStreams. Integer bounds range from 1 to 32, with the minimum no greater than the maximum; the panel form offers 4/32. Limits count simultaneously active HTTP requests separately for each direction, destination and generation of transport settings. They do not count TCP connections or users, or distribute CPU load.

Without adaptive, previous behavior, manual JSON and extra remain available. Adjustment admits new requests without aborting or replaying existing ones; auto/stream-auto transfer modes, ALPN, padding and quotas are preserved. Adaptation requires Core 1.1.22 or later in a client supporting Xera HTTP. The existing Xera wire format is retained. Profiles use measured feedback without AI training and do not guarantee DPI invisibility or an advantage in any particular country.

[Node 1.1.37 changes](docs/releases/1.1.37.md) · [Xera guide](https://github.com/lottman/Remnacust-core/blob/main/docs/XERA-HTTP.md).

## Node 1.1.36 / Core 1.1.21

Health checks distinguish Node API availability from fresh Core confirmation. A stale successful cache does not confirm recovery; explicit Core failure and SOCKS proxy errors must not appear online. Retains the 1.1.35 bundle fixes and dependencies; Core remains 1.1.21. [1.1.36 changes](docs/releases/1.1.36.md).

## Node 1.1.35 / Core 1.1.21

Updates the bundled custom Core, Node.js 26.13.1 LTS and compatible dependencies. Preserves core modes, quotas, state recovery and readiness checks. [1.1.35](docs/releases/1.1.35.md).

## Node 1.1.34 / Core 1.1.20

Fixes private API readiness, first configuration acknowledgement and recovery after a failed bind. Bundles Core 1.1.20 with Xera fixes. [1.1.34](docs/releases/1.1.34.md).

## Node 1.1.33 / Core 1.1.19 changes

After local checkpoint recovery, the first ordinary profile may replace incompatible global settings automatically, with configuration validation and checked rollback. This case does not require a separate manual restart after migration. Already acknowledged profiles and mandatory live plans do not gain this permission; later global changes still require maintenance. The initial replacement can briefly interrupt connections.

Runtime moves to Node.js 26.13 LTS. The image contains custom Core 1.1.19 (`/usr/local/bin/xray`) and stock Xray v26.11.9 (`/usr/local/bin/xray-default`). The panel's global mode defaults to custom. Default is checked before replacing the process and rejects incompatible quotas, policies or live port plans; journals are retained and limits are not silently removed. Changing binaries uses restart and verified rollback and can interrupt connections. A verified managed custom Core is preserved for compatible custom applies.

Process display names are now `rc-node` and `rc-core` (Core on Linux); the `rw-core` path and management contracts remain compatible. The Core packager rejects incomplete vendored uTLS/olcRTC inputs before writing outputs; Core 1.1.19 is bundled. The previous release's offline recovery fixes remain included, without extending expiry or quotas. [Node changes](docs/releases/1.1.33.md) · [Core changes](https://github.com/lottman/Remnacust-core/blob/main/docs/releases/1.1.19.md).

## Build and documentation

Agent development requires **Node.js 26.13 LTS**; building Core itself requires **Go 1.27.4**. From the repository root:

```bash
docker build -f node/docker/Dockerfile -t remnacust-node:local node
```

This builds the current checkout rather than downloading a stable release. The Core archive is verified using SHA-256; core changes require coordinated repackaging and rebuilding. [Agent development](node/README.en.md) · [Build guide](docs/BUILDING.md) · [Panel](https://github.com/lottman/Remnacust-panel).

## Attribution and licenses

Remnacust is maintained by lottman. The agent derives from [Remnawave Node](https://github.com/remnawave/node), retains attribution to REMNAWAVE and its contributors, and uses **AGPL-3.0-only**. Core retains **MPL-2.0** and XTLS/Xray-core attribution; dependencies retain their own licenses. [NOTICE.md](NOTICE.md) · [Support](https://t.me/lottman).
