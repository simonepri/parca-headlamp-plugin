# Parca profile links for Headlamp

Adds CPU and GPU profile links to Kubernetes resource views in
[Headlamp](https://headlamp.dev). Links open [Parca](https://www.parca.dev) in
a new tab, where you authenticate as usual. The plugin has no API client, no
proxy, and no credentials. It only reads the resource Headlamp already
fetched.

![Parca profile links in a Headlamp Deployment header](demo/gpu-deployment-links.png)

## Where links appear

Pods, workloads (Deployment, StatefulSet, DaemonSet, ReplicaSet, Job,
CronJob), and Namespaces. Other kinds render nothing.

Each view offers one merged profile: a workload covers all its pods, a Pod
covers its containers, a Namespace covers everything in it. To narrow to one
pod, open that pod. To narrow to one container, group by the container label
in Parca.

GPU entries need `gpuProfilesEnabled` and a positive `nvidia.com/gpu` request
or limit in the container spec. Labels and query parameters never qualify a
GPU context.

<details>
<summary>Pod, Job, CronJob, and Namespace views</summary>

![Pod](demo/pod-links.png)
![Job](demo/job-links.png)
![CronJob](demo/cronjob-links.png)
![Namespace](demo/namespace-links.png)

</details>

## Configuration

The release archive carries no environment settings. Serve `config.json` next
to the extracted plugin, at
`static-plugins/parca-profile-links/config.json`:

```json
{
  "schemaVersion": 1,
  "parcaBaseUrl": "https://parca.example.com",
  "allowedOrigins": ["https://parca.example.com"],
  "windowMinutes": 15,
  "gpuProfilesEnabled": false,
  "correlation": {
    "clusterLabel": "cluster",
    "namespaceLabel": "namespace",
    "workloadLabel": "workload",
    "podLabel": "pod",
    "containerLabel": "container",
    "runLabel": "run_id",
    "workloadIdentityLabelKeys": ["example.com/workload"],
    "runIdentityLabelKeys": ["example.com/run-id"]
  }
}
```

Every field is required.

| Field | Rules |
| --- | --- |
| `schemaVersion` | Must be `1`. |
| `parcaBaseUrl` | HTTPS, or HTTP on `localhost`, `127.0.0.1`, or `[::1]`. No credentials, query, or fragment. |
| `allowedOrigins` | 1 to 16 bare origins. Must include the origin of `parcaBaseUrl`. |
| `windowMinutes` | Integer from 5 to 60. |
| `gpuProfilesEnabled` | Boolean. GPU links also need `nvidia.com/gpu` in the container spec. |
| `correlation.*Label` | Names of the labels Parca stores. Prometheus syntax, `[A-Za-z_][A-Za-z0-9_]*`. |
| `correlation.*IdentityLabelKeys` | Kubernetes label keys read off the resource. 1 to 16 each. |

The two `correlation` groups sit on opposite sides of the lookup. `*Label`
names labels in Parca and goes into the query. `*IdentityLabelKeys` names
Kubernetes labels the plugin reads from the resource to fill that query in. So
links only resolve to data if parca-agent stores profiles under the label
names you list here.

Deep links follow the Parca v0.28 UI contract and assume the stock profile
types,
`parca_agent_cpu:samples:count:cpu:nanoseconds:delta` and
`parca_agent:gpu_time:nanoseconds:gpu_time:nanoseconds:delta`.

Nothing renders when the config is missing or invalid. It must be under 16 KiB
and is fetched once per page load, so reload Headlamp after changing it.

Correlation label keys are only as trustworthy as whatever sets them. Use keys
an admission policy or owning controller validates.

## Install

In-cluster, add an init container to your Headlamp Helm values that downloads
the release archive, checks it against the checksum published with the release,
and unpacks it into the shared plugins directory. Serve `config.json` beside
it, usually from a ConfigMap. `examples/headlamp-values.yaml` shows the layout,
mounting a locally built plugin instead of a download.

Without a `config.json`, the plugin falls back to whatever you enter under
Settings, which suits desktop Headlamp. A deployed `config.json` always wins,
so an admin keeps control of the allowlist for everyone.

On desktop, use the Plugin Catalog or
`pluginctl install <artifacthub-url>`. Both read from Artifact Hub.
`artifacthub-pkg.yml` holds that listing, though it only resolves once the
repository is registered on Artifact Hub and a release exists.

## Development

```console
pnpm install
pnpm tsc
pnpm lint
pnpm test
pnpm build
```

`examples/demo.sh` runs the plugin in a [kind](https://kind.sigs.k8s.io) cluster.
Parca does not need to be running, since links are built from the config and
the resource alone. The screenshots in `demo/` come from that cluster.

## Release

`release-please` proposes a release pull request from conventional commits.
Merging it publishes a GitHub release, and CI attaches the archive plus
`SHA256SUMS`, then records the URL and checksum in `artifacthub-pkg.yml`.
`pnpm release:archive` builds the archive locally. Ownership, order, and
timestamps are fixed, so repeated builds on the same platform are identical,
but GNU and BSD tar encode ustar headers differently, so a macOS build will
not match a Linux one byte for byte. Verify downloads against the
`SHA256SUMS` published with the release.

## License

[MIT](LICENSE)
