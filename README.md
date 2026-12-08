# Bartlized Restic backend

<a id="service-and-state-boundary"></a>

Authenticated HTTPS repositories with append-only writers, scoped recovery readers, independent replication and automatic endpoint reconstruction. Applications own consistent capture and application recovery; this package owns repository storage access and native repository operations.

New endpoint: follow the recipe below. Existing endpoint: [resume access](#resume-an-existing-deployment), then choose an operation. Run workstation Bash, keep tracing off and stop at a failed command. Creation is not a replay or partial-state repair procedure.

- [Install a new endpoint](#prerequisites-and-release)
- [Resume an existing deployment](#resume-an-existing-deployment)
- [Stop and start](#stop-and-start)
- [Add a repository](#add-a-repository) and [connect an application](#connect-an-application)
- [Replicate](#scheduled-replication), [recover files](#recover-from-the-secondary) or [replace the endpoint](#replace-an-endpoint-on-fresh-storage)
- [Remove/reinstall](#supported-uninstall) and [maintain repositories](#native-maintenance)

## Prerequisites and release

Use the [operator tools](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#check-the-workstation). Repository acceptance, manual file recovery and native maintenance need Restic 0.19.1 and jq on an operator-controlled host, not necessarily the workstation. That host needs HTTPS access, operation-scoped repository inputs, a validating CA bundle and writable working/cache directories. Keep verification/recovery reader and writer contexts separate from the trusted [maintenance context](#native-maintenance), which uses existing repository-admin authority and requires capacity for the selected repository. Supply an amd64 Kubernetes cluster, registry egress, enforced NetworkPolicy and ReadWriteOnce storage with POSIX permissions, locking, atomic rename and fsync. Allocate repository, copy and reconstruction headroom. The default route needs Traefik's IngressRouteTCP CRD and websecure entrypoint, cert-manager, public ports 80/443 and authorized DNS. [Base](https://github.com/bartlapp/base-k3s/blob/main/README.md) supplies this single-node profile; an equivalent external cluster is sufficient.

Start with its version-1 installation record, complete resource references and retained cluster access. Base or the cluster administrator supplies these; do not initialize another record or merely add a version field to an old one. No company tooling, password store or other Bartl service is required.

This maintained procedure requires `ResticApplication` `v1alpha2`, CR-owned `spec.running` and a Secret-only TLS interface without chart-owned issuance. It targets rest-server 0.14.0, nginx 1.28.0 and Restic 0.19.1, with immutable runtime image references. New installations resolve the latest stable chart through Helm; older resolved releases use their matching prior procedure, not these instructions. A stable release providing these interfaces is a prerequisite for continuing below; do not substitute a prerelease silently.

Use direnv-hooked Bash and the prepared cluster directory. For an external cluster, use the shared [supplied cluster access](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#use-supplied-cluster-access) procedure; no Hetzner machine fields are needed.

Select the prepared cluster directory:

```bash
cd "${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation/clusters/cluster-1"
```

Resolve latest stable once. The interface check stops before installation configuration or cluster resources change if that release does not support this procedure:

```bash
set -euo pipefail
umask 077
mkdir -p "$WORK_DIR/packages"
CHART_STAGE=$(mktemp -d "$WORK_DIR/packages/.restic.XXXXXX")
helm pull oci://ghcr.io/bartlapp/bartl-restic --untar --untardir "$CHART_STAGE"
export PACKAGE_VERSION
PACKAGE_VERSION=$(helm show chart "$CHART_STAGE/bartl-restic" | yq -er '.version')
printf 'Procedure: https://github.com/bartlapp/bartl-restic/blob/v%s/README.md\nRelease: https://github.com/bartlapp/bartl-restic/releases/tag/v%s\n' "$PACKAGE_VERSION" "$PACKAGE_VERSION"
yq -e '.spec.versions[] | select(.name == "v1alpha2" and .served == true) |
  .schema.openAPIV3Schema.properties.spec.properties.running.type == "boolean"' \
  "$CHART_STAGE/bartl-restic/crds/resticapplications.yaml" >/dev/null || {
  printf '%s\n' 'Stop: latest stable does not provide the lifecycle interface required by this procedure. Use its matching procedure; stable delivery of the maintained interface is required to continue here.' >&2
  exit 1
}
jq -e '.definitions.service.properties |
  type == "object" and has("tlsSecret") and (has("tls") | not)' \
  "$CHART_STAGE/bartl-restic/interface.schema.json" >/dev/null || {
  printf '%s\n' 'Stop: latest stable does not provide the required Secret-only TLS interface. Use its matching prior procedure; do not continue with these instructions.' >&2
  exit 1
}
```

The registry supplies immutable charts and pinned images; the local chart cache is disposable. Record the resolved chart/version and retain its matching procedure/release evidence with the installation configuration. Resume and operate each deployment or prepared recovery target using its recorded artifact; never resolve latest again mid-operation. Retain configuration, encrypted history and protected keys independently of the covered failure domain. Before relying on backups, agree data-loss/interruption limits, source retirement, primary/secondary retention, holds, capacity and responsibility for alerts, integrity checks and restore exercises. A schedule is not a recovery objective.

## Configure a new endpoint

Choose unused deployment and instance keys and a fresh namespace. Reuse a package key only when its recorded chart and version match the acquired artifact; otherwise choose an unused package key. These assignments preserve unrelated installation content. The release name in this recipe is backup. A replacement retains the original instance and uses the recovery procedure instead.

```bash
{
export DEPLOYMENT=restic
export INSTANCE=restic
export NS=backup
export RELEASE=backup
export PACKAGE=restic
export REPOSITORY=records
export CAPACITY=20Gi
yq -e '.packages[strenv(PACKAGE)] == null or
  (.packages[strenv(PACKAGE)].version == strenv(PACKAGE_VERSION) and
   .packages[strenv(PACKAGE)].chart == "oci://ghcr.io/bartlapp/bartl-restic")' "$VALUES" >/dev/null
yq -i '
  .deployments[strenv(DEPLOYMENT)] = {
    "instance": strenv(INSTANCE), "cluster": strenv(CLUSTER_ID),
    "namespace": strenv(NS), "release": strenv(RELEASE), "package": strenv(PACKAGE)
  } |
  .services[strenv(INSTANCE)] = {"repositories": [{"name": strenv(REPOSITORY)}]} |
  .packages[strenv(PACKAGE)] = (.packages[strenv(PACKAGE)] // {
    "version": strenv(PACKAGE_VERSION), "chart": "oci://ghcr.io/bartlapp/bartl-restic"
  })
' "$VALUES"
DEPLOYMENT_DIR="$WORK_DIR/clusters/$CLUSTER_ID/applications/$INSTANCE"
CLUSTER_ENV=../../.envrc
if [ "$DEPLOYMENT" != "$INSTANCE" ]; then
  DEPLOYMENT_DIR="$DEPLOYMENT_DIR/deployments/$DEPLOYMENT"
  CLUSTER_ENV=../../../../.envrc
fi
mkdir -p "$DEPLOYMENT_DIR" "$WORK_DIR/packages/$PACKAGE"
(
  set -o noclobber
  printf 'source_env %s\nload_deployment "%s"\n' "$CLUSTER_ENV" "$DEPLOYMENT" > "$DEPLOYMENT_DIR/.envrc"
)
if [ ! -d "$WORK_DIR/packages/$PACKAGE/$PACKAGE_VERSION" ]; then
  mv "$CHART_STAGE/bartl-restic" "$WORK_DIR/packages/$PACKAGE/$PACKAGE_VERSION"
fi
rm -r "$CHART_STAGE"
direnv allow "$DEPLOYMENT_DIR"
cd "$DEPLOYMENT_DIR"
}
```

For an idle endpoint, set the selected service's repositories to [] instead; skip repository credentials and file-round-trip acceptance. Idle endpoints serve trusted TLS with HTTP 404. To override hostname, claim, TLS Secret or routing, set the [service inputs](#helm-inputs-and-connections) before rendering.

Wait for the next prompt: the selector loads the recorded deployment and normalized `CHART` path. The grouped setup above records choices and enters their directory before direnv reloads. Render the package's nonsecret declarations:

```bash
helm template "$RELEASE" "$CHART" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/restic-connections.yaml"
RESTIC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/restic-connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/restic-connections.yaml")
CLAIM=$(yq -er '.storage.claims[strenv(INSTANCE)].repository.claimName' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" get nodes,storageclass
kubectl --context "$KUBE_CONTEXT" create namespace "$NS"
```

The selected cluster's access file is explicit, never inherited from another terminal target. Connection declarations are calculations, not proof of issued credentials or existing repositories.

Create the new claim using the selected capacity and default StorageClass:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" create -f - <<EOF
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: $CLAIM
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: $CAPACITY
EOF
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc "$CLAIM"
```

WaitForFirstConsumer storage may remain Pending until scheduling. For retained-state reinstall, reuse the intact claim through that separate procedure; never attach another active installation's claim. The PVC and Secrets are operator-owned.

## Prepare DNS, TLS and repository credentials

Inspect the ingress address:

```bash
kubectl --context "$KUBE_CONTEXT" -n kube-system get service traefik -o wide
INGRESS_IPV4=$(kubectl --context "$KUBE_CONTEXT" -n kube-system get service traefik -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
printf '%s -> %s\n' "$RESTIC_HOST" "$INGRESS_IPV4"
dig "$RESTIC_HOST" A +trace
dig @1.1.1.1 +short "$RESTIC_HOST" A
dig @8.8.8.8 +short "$RESTIC_HOST" A
```

Create the authorized A record at your DNS provider; inspect ownership before changing an existing record and correct conflicting AAAA records. Require authoritative and public answers reaching this ingress before HTTPS acceptance. Traefik passes TLS through to nginx, which owns repository authentication.

### Prepare the endpoint certificate

The namespace must exist. In the workstation shell, retain `KUBE_CONTEXT`, `NS` and the rendered `TLS_SECRET`, and set the application hostname:

```bash
export TLS_HOST="$RESTIC_HOST"
export KUBE_CONTEXT NS TLS_SECRET
```

For automated issuance, follow Base's [DNS-01 cluster preparation](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-dns-01-issuance) once per cluster, then [prepare an application certificate](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-an-application-certificate) with these shell inputs. Continue only after its Certificate is Ready and the declared TLS Secret exists in this namespace. Issuance does not require enabling application ingress.

Alternatively, supply an independently issued certificate/key covering `TLS_HOST` and create the declared Secret below. This path does not require cert-manager:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret tls "$TLS_SECRET" \
  --cert="$INSTALL_DIR/tls/fullchain.pem" --key="$INSTALL_DIR/tls/key.pem"
```

For a genuinely new repository, supply a validating public/private CA bundle at INSTALL_DIR/protected/ca.crt, then generate its independent encryption key and three transport passwords once. For supplied or recovered credentials, restore these same files instead; never generate another key for existing history. Run in an empty repository input directory:

```bash
directory="$INSTALL_DIR/protected/repositories/$REPOSITORY"
mkdir -p "$directory"
(
  set -o noclobber
  for key in password writer.restPassword reader.restPassword admin.restPassword; do
    openssl rand -hex 32 | tr -d '\n' > "$directory/$key"
  done
  for role in writer reader admin; do
    printf '%s:%s\n' "$role" "$(openssl passwd -apr1 -stdin < "$directory/$role.restPassword")"
  done > "$directory/htpasswd"
)
```

Independently protect the files before creating runtime copies. Retain htpasswd as well as passwords: regenerating salted hashes or rotating inputs during admitted work triggers re-admission and can interrupt that work. Create the repository's declared Secrets:

```bash
directory="$INSTALL_DIR/protected/repositories/$REPOSITORY"
AUTH=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].authSecret' "$INSTALL_DIR/restic-connections.yaml")
KEY=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].passwordSecret' "$INSTALL_DIR/restic-connections.yaml")
ADMIN=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].adminSecret' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$AUTH" --from-file=htpasswd="$directory/htpasswd"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$KEY" --from-file=password="$directory/password"
printf admin > "$directory/admin.username"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$ADMIN" \
  --from-file=username="$directory/admin.username" --from-file=restPassword="$directory/admin.restPassword" \
  --from-file=password="$directory/password" --from-file=ca.crt="$INSTALL_DIR/protected/ca.crt"
```

The accounts are exactly writer, reader and admin, with different passwords for each repository and role. Writer may append but not overwrite/delete backup contents. Reader may read contents and create/delete exact native locks, not mutate backup data. Admin permits destructive maintenance and must not reach consumers. Native locks coordinate cooperative clients, not malicious credential holders. Never disable locking or blindly unlock after a failure.

For a **new secondary endpoint only**, give its repository a recovery source before first installation. Use a distinct instance, hostname, namespace and claim; its own key above remains independent. Supply primary reader files (`username`, `restPassword`, `password`, `ca.crt`), not primary admin access:

```bash
export RECOVERY_HOST=primary.example.org
export RECOVERY_REPOSITORY=records
export RECOVERY_INPUTS="$INSTALL_DIR/protected/credentials/$REPOSITORY-primary-reader"
export RECOVERY_SECRET="$REPOSITORY-primary-reader"
yq -i '(.services[strenv(INSTANCE)].repositories[] | select(.name == strenv(REPOSITORY))).recovery = {
  "host": strenv(RECOVERY_HOST), "repository": strenv(RECOVERY_REPOSITORY),
  "credentialsSecret": strenv(RECOVERY_SECRET)
}' "$VALUES"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$RECOVERY_SECRET" \
  --from-file="$RECOVERY_INPUTS/"
```

The native worker initializes with copied chunker parameters, copies history and verifies the destination. A failed lookup refuses startup; only confirmed empty history permits empty initialization. Existing intact local repositories do not consult this recovery source.

## Install and verify

For an idle endpoint, no repository credentials or CA input are needed. For a populated endpoint, the native worker initializes new repositories; do not run restic init yourself.

### Create application intent

Create a full new application once, with explicit target intent. New endpoints default to running; select `INITIAL_RUNNING=false` for an initially stopped endpoint. Replacement and retained-state reinstall select their own new intent, never copy the source CR. The API is a clean cutover: no adoption/conversion of old management resources. If the installed cluster-wide CRD cannot support this candidate and all remaining controllers, use a new target cluster.

```bash
export INITIAL_RUNNING=true
kubectl --context "$KUBE_CONTEXT" get crd resticapplications.restic.bartl.sh \
  --ignore-not-found -o json > "$INSTALL_DIR/installed-crd.json"
if [ -s "$INSTALL_DIR/installed-crd.json" ]; then
  jq -e 'any(.spec.versions[]; .name == "v1alpha2" and .served and .storage)' "$INSTALL_DIR/installed-crd.json"
else
  kubectl --context "$KUBE_CONTEXT" create -f "$CHART/crds/resticapplications.yaml"
fi
kubectl --context "$KUBE_CONTEXT" wait crd/resticapplications.restic.bartl.sh \
  --for=condition=Established --timeout=60s
helm template "$RELEASE" "$CHART" --namespace "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --show-only templates/application.yaml |
  yq '.metadata.namespace = strenv(NS) |
    .metadata.annotations."meta.helm.sh/release-name" = strenv(RELEASE) |
    .metadata.annotations."meta.helm.sh/release-namespace" = strenv(NS) |
    .spec.running = (strenv(INITIAL_RUNNING) == "true")' |
  kubectl --context "$KUBE_CONTEXT" create -f -
```

`kubectl create` rejects occupied targets; do not substitute apply. Inspect CRD semantics, not just its version name. Lookup errors stop this procedure rather than implying absence. Helm's ownership metadata allows the static release to manage this CR without owning `running`.

Helm uses client-side updates for static configuration. Changed values and removals are patched against the previous release manifest; live `running` remains absent from both manifests. Release membership is not Kubernetes field ownership. Direct configuration edits remain supported and need explicit restoration; unchanged Helm values do not repair arbitrary drift. For an existing SSA release, first follow the shared [same-version transition procedure](https://github.com/bartlapp/bartl-app/blob/main/docs/how-to-bartlize.md#change-an-existing-ssa-release-to-client-side-updates) with `APPLICATION=resticapplication/backup-restic`.

### Install static configuration

Install without resetting the precreated intent:

```bash
helm install "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
if [ "$INITIAL_RUNNING" = true ]; then CONDITION=Ready; else CONDITION=Stopped; fi
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for="condition=$CONDITION" --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == $CONDITION and .status == "True" and .observedGeneration == $g)' --arg CONDITION "$CONDITION"
if [ "$INITIAL_RUNNING" = true ]; then
  JOB=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o jsonpath='{.status.operation.jobName}')
  kubectl --context "$KUBE_CONTEXT" -n "$NS" logs "job/$JOB"
fi
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,service
```

Helm waits for controller infrastructure, not application acceptance. Native condition waits check the condition's observed generation against the live object; the JSON check also checks current-generation acknowledgement. An initially stopped endpoint must have no executing endpoint/lifecycle/copy Pods; perform HTTPS/repository acceptance after explicit start. For running endpoints require current-generation Ready and trusted HTTPS. For an idle endpoint, check HTTP 404 without disabling certificate verification:

```bash
curl --silent --show-error -o /dev/null -w '%{http_code}\n' "https://$RESTIC_HOST/"
```

### Certificate renewal

Keep the certificate and Secret renewed through their external owner. Restic includes the TLS Secret's resource version in its admission input hash. After successful admission, a Secret update automatically withdraws access, drains the endpoint and native copy work, and runs native repository checks before starting the endpoint again. Renewal therefore interrupts repository access and can interrupt client or copy operations; this is not nginx hot reload. Monitor application Ready and verify trusted HTTPS after renewal.

A TLS Secret update during an already admitted native lifecycle operation instead fails that operation and leaves the target stopped; ordinary stop/start does not clear this failure. Inspect diagnostics and [replace the failed target](#replace-an-endpoint-on-fresh-storage) rather than replaying native work.

### Verify repository access from a client

For a populated endpoint, run this round-trip on the selected verification host. It checks the public HTTPS interface, not application-consistent capture. Never substitute direct access to the backend's volume. The [reference walkthrough](https://github.com/bartlapp/bartl-app/blob/main/docs/reference-installation/applications.md#verify-a-repository-from-a) prepares A as this client.

Supply that repository's `password`, `writer.restPassword`, `reader.restPassword` and `ca.crt` in a protected directory on the client. Do not transfer repository-admin credentials. Select its URL from the endpoint's declaration and the absolute client input directory. If the calling procedure already supplies these variables, keep them instead of the examples:

```bash
export REPOSITORY_URL=rest:https://restic.acme.fke.systems/keycloak/
export REPOSITORY_INPUTS="$HOME/bartl-verification/keycloak"
```

On that client, execute:

```bash
(
  set -euo pipefail
  umask 077
  directory="$REPOSITORY_INPUTS"
  export RESTIC_REPOSITORY="$REPOSITORY_URL"
  export RESTIC_PASSWORD_FILE="$directory/password"
  export RESTIC_REST_USERNAME=writer
  export RESTIC_REST_PASSWORD="$(cat "$directory/writer.restPassword")"
  work=$(mktemp -d "$directory/roundtrip.XXXXXX")
  printf 'Standalone backup acceptance\n' > "$work/input"
  restic --cacert "$directory/ca.crt" backup "$work/input" --json > "$work/backup.jsonl"
  snapshot=$(jq -ers '[.[] | select(.message_type == "summary")][0].snapshot_id' "$work/backup.jsonl")
  export RESTIC_REST_USERNAME=reader
  export RESTIC_REST_PASSWORD="$(cat "$directory/reader.restPassword")"
  restic --cacert "$directory/ca.crt" snapshots "$snapshot"
  restic --cacert "$directory/ca.crt" restore "$snapshot" --target "$work/restored"
  cmp "$work/input" "$work/restored${work}/input"
  rm -r "$work"
)
```

Keep the point until retention authorizes deletion. Hand consumers only their repository URL, encryption key, scoped reader/writer credentials and validating CA. Independently retain history and keys; reader transport credentials alone cannot decrypt it.

Return to the workstation's selected deployment for package operations. Application capture/reconstruction uses packaged native workers. [Repository maintenance](#native-maintenance) runs separately on the selected operator-controlled host; it does not require Restic on the workstation.

### Retain operating and recovery inputs

Keep `installation.yaml` and the deployment selector. Protect the following files independently of the endpoint; runtime Kubernetes Secrets are copies, not their sole custody:

| Files relative to `INSTALL_DIR` | Scope and consumer |
| --- | --- |
| `protected/repositories/<name>/password` | Instance-wide repository encryption key; native workers and scoped consumers. |
| `protected/repositories/<name>/{htpasswd,writer.restPassword,reader.restPassword,admin.restPassword}` | Instance-wide authentication; retain the existing hashes. Admin authority stays with endpoint maintenance. |
| `protected/ca.crt` | Trust bundle used by native clients and credential Secrets. |
| `tls/{fullchain.pem,key.pem}` | Independently supplied deployment certificate/key, when used instead of target-side issuance. |
| `protected/credentials/<secretName>/{username,restPassword,password,ca.crt}` | Instance-wide supplied recovery-reader or replication-writer inputs, keyed by the retained Secret name. |

Materialize supplied recovery-reader and replication-writer files at `protected/credentials/<secretName>/`, where `<secretName>` is the existing repository recovery or copy destination `credentialsSecret`. Retrieve all four files from independent custody before creating the runtime Secret; do not infer one endpoint's credentials from another. Retrieve the original repository keys/passwords before replacement or reinstall; never regenerate them to make a missing input disappear. Keep chart caches, rendered declarations, logs and plaintext files out of Git. Retain temporary receipts needed by an active operation, not a permanent installation success log.

Keep an independently decryptable custody copy of this complete input set, the selected immutable chart/images, cluster access, DNS authorization and secondary history outside the primary failure/admin domain. No `pass` installation is required: use the customer-authorized encrypted store or offline encrypted medium and document how its successor retrieves the files into these exact protected paths. Keep its decryption key and access grants usable without the lost workstation, cluster or endpoint. Before handover, have the successor retrieve the retained files without displaying secrets, use the scoped reader and encryption key to restore an older point from the secondary, and verify a new writer/reader round-trip on the accepted endpoint. Retain the tested access references, package identities, primary/secondary URLs, namespace/release/claim bindings, retention/hold decisions and named operating/alerting owners with the installation record. A copy that only its original author can decrypt is not custody.

## Resume an existing deployment

### Load retained context

In direnv-hooked Bash, enter the actual retained deployment directory. A replacement uses its nested `applications/<instance>/deployments/<deployment>` directory.

```bash
cd "${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation/clusters/cluster-1/applications/restic"
```

At the next prompt, the selector has loaded the retained deployment and cluster access. It does not acquire a chart or render package declarations.

```bash
set -euo pipefail
umask 077
```

### Inspect an installed endpoint

After loading context, inspect the live application when it is expected to exist. This needs cluster access, not the package chart:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o yaml
```

A missing resource during ordinary operation is an error, not permission to initialize or reinstall it. For deliberate retained-state reinstall, continue at [Reinstall retained state](#reinstall-retained-state) without this inspection.

### Prepare chart-backed operations

After [loading retained context](#load-retained-context), reacquire the recorded package only if its cache is absent, then refresh its connection declarations. Run this preparation for the selected deployment before the Helm/declaration operations below; it creates no credentials, claims or cluster resources. Restore protected files from independent custody only for operations that need them.

```bash
if [ ! -d "$CHART" ]; then
  mkdir -p "$WORK_DIR/packages/$PACKAGE"
  CHART_STAGE=$(mktemp -d "$WORK_DIR/packages/.restic.XXXXXX")
  helm pull "$CHART_REF" --version "$PACKAGE_VERSION" --untar --untardir "$CHART_STAGE"
  mv "$CHART_STAGE/bartl-restic" "$CHART"
  rm -r "$CHART_STAGE"
fi
helm template "$RELEASE" "$CHART" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/restic-connections.yaml"
RESTIC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/restic-connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/restic-connections.yaml")
CLAIM=$(yq -er '.storage.claims[strenv(INSTANCE)].repository.claimName' "$INSTALL_DIR/restic-connections.yaml")
```

The selected chart resolves the retained deployment, checks its namespace, release and package version against Helm, and applies only static `ingressEnabled` overrides. Runtime intent belongs solely to the application CR. Direct `instance` selection remains available for standalone values without a deployment record. Repeat chart preparation only for static Helm/declaration operations after switching deployments.

Continue with the selected operation.

## Stop and start

First [load retained context](#load-retained-context). No chart preparation, connection rendering or installation-value change is needed. Export needed lifecycle/copy logs before stopping: ending active work may delete Jobs and their Pods. Keep other operators/reconcilers from changing intent during the operation.

First finish or cancel [operator-owned maintenance](#maintenance-completion-and-interruption) and confirm its execution has ended; stopping the endpoint does not cancel a client on another host.

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch resticapplication/backup-restic \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Stopped" and .status == "True" and .observedGeneration == $g)'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,cronjobs
```

Require no active endpoint, lifecycle or copy Pods. Stop withdraws serving, suspends copy admission and safely ends active native work. Incomplete mutation remains failed; an unambiguously bound completed native success may be retained, but cannot reopen writers while stopped. A stop request or unreachable API is not confirmed retirement. An already admitted endpoint can continue serving through API observation loss indefinitely; independent retirement is required if confirmed drainage is unavailable.

Start the same deployment again:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch resticapplication/backup-restic \
  --type=merge -p '{"spec":{"running":true}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
```

The controller observes and checks retained repositories again. Ordinary process/controller restart while running uses retained state without reinitializing it or consulting recovery sources.

### Established-serving withdrawal

The controller solely owns withdrawal and confirmed drainage of established HTTPS serving: it removes Service access, scales the endpoint down and waits for owned workloads to end before reporting current-generation `Stopped`. A pending request is not drainage. Keep the controller available; after an interruption it reconciles the retained stop intent. PVC annotation changes alone are not a controller-independent withdrawal interface.

Every new HTTPS process still requires positive application and PVC admission. Once admitted, nginx continues serving through API observation loss without a time limit; changing intent while the controller is unavailable does not itself stop that process. Native lifecycle and copy work retain their ongoing guards. The serving worker handles the nginx image's `SIGQUIT` stop signal as well as `SIGTERM` and `SIGINT`, forwarding graceful nginx `QUIT` with a bounded 20-second fallback after signal handling begins. Whole-endpoint stop may interrupt transfers, including a download whose HTTP headers already reported success; clients must require native-operation success and complete verified data, not HTTP status alone. Finish required publication and replication before stop. If controller recovery cannot establish actual drainage, independently retire the source before activating a replacement.

The [focused observation exercise](tests/observation.mjs) checks active-transfer stop/drain, established service during API loss, refused fresh admission and controller recovery completing pending stop. Its observed results belong to the exact candidate's release evidence; the changed path is not qualified by earlier release results.

## Apply static configuration and restart the controller

### Reapply the selected package while stopped

Use this for deliberate static configuration changes to the same recorded package, not a release upgrade. First [stop the endpoint](#stop-and-start) and confirm drainage, then [prepare chart-backed operations](#prepare-chart-backed-operations). Edit only the intended static settings in the retained installation record, or leave it unchanged to reapply them. Do not recreate the application or set `running` through Helm.

```bash
helm upgrade "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" --reset-values -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.spec.running == false and
    (.metadata.generation as $g | .status.observedGeneration == $g and
      any(.status.conditions[]; .type == "Stopped" and .status == "True" and .observedGeneration == $g))'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,cronjobs
```

Require no active endpoint, lifecycle or copy Pods. Static reapplication does not authorize starting the endpoint.

### Restart only the controller

First [load retained context](#load-retained-context). No chart is needed. Keep other intent writers excluded; the controller restart must preserve the observed running or stopped selection:

```bash
CONDITION=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json |
  jq -er 'if .spec.running then "Ready" else "Stopped" end')
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout restart deployment/backup-restic-controller
kubectl --context "$KUBE_CONTEXT" -n "$NS" rollout status deployment/backup-restic-controller --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for="condition=$CONDITION" --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e --arg CONDITION "$CONDITION" '.spec.running == ($CONDITION == "Ready") and
    (.metadata.generation as $g | .status.observedGeneration == $g and
      any(.status.conditions[]; .type == $CONDITION and .status == "True" and .observedGeneration == $g))'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,cronjobs
```

A stopped endpoint must still have no active endpoint, lifecycle or copy Pods. To resume it, use the ordinary [start block](#stop-and-start), then repeat [repository access verification](#verify-repository-access-from-a-client).

## Add a repository

Starting condition: a healthy endpoint with [chart-backed operations prepared](#prepare-chart-backed-operations), no admitted work that must finish uninterrupted, and an unused repository name. Do not remove existing declarations: undeclared local history refuses re-admission, even for an otherwise idle endpoint.

If the endpoint was idle, supply the validating CA bundle at `"$INSTALL_DIR/protected/ca.crt"` before running the commands below.

```bash
export REPOSITORY=paperless
yq -i '.services[strenv(INSTANCE)].repositories += [{"name": strenv(REPOSITORY)}]' "$VALUES"
helm template "$RELEASE" "$CHART" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/restic-connections.yaml"
RESTIC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/restic-connections.yaml")
directory="$INSTALL_DIR/protected/repositories/$REPOSITORY"
mkdir -p "$directory"
(
  set -o noclobber
  for key in password writer.restPassword reader.restPassword admin.restPassword; do
    openssl rand -hex 32 | tr -d '\n' > "$directory/$key"
  done
  for role in writer reader admin; do
    printf '%s:%s\n' "$role" "$(openssl passwd -apr1 -stdin < "$directory/$role.restPassword")"
  done > "$directory/htpasswd"
)
AUTH=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].authSecret' "$INSTALL_DIR/restic-connections.yaml")
KEY=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].passwordSecret' "$INSTALL_DIR/restic-connections.yaml")
ADMIN=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].adminSecret' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$AUTH" --from-file=htpasswd="$directory/htpasswd"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$KEY" --from-file=password="$directory/password"
printf admin > "$directory/admin.username"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$ADMIN" \
  --from-file=username="$directory/admin.username" --from-file=restPassword="$directory/admin.restPassword" \
  --from-file=password="$directory/password" --from-file=ca.crt="$INSTALL_DIR/protected/ca.crt"
helm upgrade "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" --reset-values -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
```

Retain new credentials independently before enabling consumers. Native admission initializes the new repository and drains/reopens the endpoint; verify writer/reader access before handing it over. Rotation is a separate coordinated change, not rerunning credential generation.

## Connect an application

Use one declared repository per logical application. The [Keycloak release records](https://github.com/bartlapp/bartl-keycloak/releases) and [Paperless release records](https://github.com/bartlapp/bartl-paperless/releases) identify their installation, identity setup, capture and reconstruction procedures. Read each consumer's recorded package version and follow its matching version-bound README, not a default-branch procedure.

First [prepare chart-backed operations](#prepare-chart-backed-operations) for Restic, then choose the already declared repository and the consumer's actual working directory. Export only scoped files in the layout consumed by those recipes; the destination reader/writer directories must be new:

```bash
export REPOSITORY=paperless
export CONSUMER_DIR="$WORK_DIR/clusters/cluster-1/applications/paperless"
REPOSITORY_URL=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].repository' "$INSTALL_DIR/restic-connections.yaml")
printf '%s\n' "$REPOSITORY_URL"
mkdir -p "$CONSUMER_DIR/repository"
for role in reader writer; do
  mkdir "$CONSUMER_DIR/repository/$role"
  printf '%s' "$role" > "$CONSUMER_DIR/repository/$role/username"
  cp "$INSTALL_DIR/protected/repositories/$REPOSITORY/$role.restPassword" "$CONSUMER_DIR/repository/$role/restPassword"
  cp "$INSTALL_DIR/protected/repositories/$REPOSITORY/password" "$CONSUMER_DIR/repository/$role/password"
  cp "$INSTALL_DIR/protected/ca.crt" "$CONSUMER_DIR/repository/$role/ca.crt"
done
```

Supply that declaration's URL as the consumer's `backup.repository` input and follow its runtime-Secret and backup procedure. The consumer owns capture and reconstruction; this handoff creates neither an application backup nor a new repository.

<a id="replication-mechanism"></a>

## Scheduled replication

Starting condition: both endpoints are usable, with independent storage, credentials and TLS. For a new secondary, its repository recovery declaration selects the primary and primary reader credentials; automatic initialization copies chunker parameters and history into its own independent key. Once established, intact secondary startup needs no primary access. Never initialize an existing secondary manually.

On the primary, first [prepare chart-backed operations](#prepare-chart-backed-operations), then choose an unused copy name, local repository, secondary host/repository and independently recovered destination input directory. The directory contains username (exactly writer), restPassword, password and ca.crt for the secondary. Keep secondary reader access independently too.

```bash
export COPY=secondary
export REPOSITORY=records
export SECONDARY_HOST=secondary.example.org
export SECONDARY_REPOSITORY=records
export SECONDARY_INPUTS="$INSTALL_DIR/protected/credentials/$REPOSITORY-replication-$COPY"
export COPY_SCHEDULE='*/15 * * * *'
export COPY_SECRET="$REPOSITORY-replication-$COPY"
KEY=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].passwordSecret' "$INSTALL_DIR/restic-connections.yaml")
export KEY
yq -i '.services[strenv(INSTANCE)].replication += [{
  "name": strenv(COPY), "repository": strenv(REPOSITORY), "sourceCredentialsSecret": strenv(KEY),
  "destination": {"host": strenv(SECONDARY_HOST), "repository": strenv(SECONDARY_REPOSITORY), "credentialsSecret": strenv(COPY_SECRET)},
  "schedule": strenv(COPY_SCHEDULE), "timeZone": "Etc/UTC", "suspend": false, "activeDeadlineSeconds": 3600
}]' "$VALUES"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$COPY_SECRET" --from-file="$SECONDARY_INPUTS/"
helm upgrade "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" --reset-values -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
JOB="copy-$(date -u +%Y%m%d%H%M%S)"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create job "$JOB" --from="cronjob/backup-restic-copy-$COPY"
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "job/$JOB" --for=condition=complete --timeout=65m
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs "job/$JOB"
```

Each run copies available history, skips native matching copies and never mirrors source deletions. Do not configure overlapping copies of the same source/destination pair or copy back to the same repository. Jobs use local source access, native source-read/destination-append locks, no retry/unlock and a configurable one-hour deadline. A generation change cancels old work; do not rotate mounted credentials during required work.

Require secondary full-data integrity checking and a restore of the selected point, not just Job success. Monitor the newest usable secondary point's original capture time, failed/overdue copies and capacity through an alert path outside the covered failure. Only complete, verified secondary history protects against primary loss. A successful no-op copy does not prove recent capture. Primary retention must cover the accepted replication outage; independently deleted secondary points may be copied again while still present at primary.

## Recover from the secondary

Consumers can recover directly from the surviving endpoint without rebuilding primary. Supply its reader/key/CA and select its full destination snapshot ID. Copy preserves tree and originating original metadata, not necessarily snapshot IDs; original can refer to an earlier copy source.

Run the following on the selected recovery host with native Restic 0.19.1 and its independently supplied reader files. The paths are on that host, not implicitly on the operator's laptop. Ordinary application reconstruction remains owned by its package.

```bash
export SECONDARY_URL=rest:https://secondary.example.org/records/
export SECONDARY_INPUTS=/protected/secondary/reader
export RESTORE_DIR=/protected/restored-files
(
  export RESTIC_REPOSITORY="$SECONDARY_URL"
  export RESTIC_PASSWORD_FILE="$SECONDARY_INPUTS/password"
  export RESTIC_REST_USERNAME=$(cat "$SECONDARY_INPUTS/username")
  export RESTIC_REST_PASSWORD=$(cat "$SECONDARY_INPUTS/restPassword")
  restic --cacert "$SECONDARY_INPUTS/ca.crt" list snapshots
)
```

Choose the authorized full ID from that inventory, inspect it and restore:

```bash
export FULL_SNAPSHOT_ID=REPLACE_WITH_SELECTED_64_CHARACTER_ID
(
  export RESTIC_REPOSITORY="$SECONDARY_URL"
  export RESTIC_PASSWORD_FILE="$SECONDARY_INPUTS/password"
  export RESTIC_REST_USERNAME=$(cat "$SECONDARY_INPUTS/username")
  export RESTIC_REST_PASSWORD=$(cat "$SECONDARY_INPUTS/restPassword")
  restic --cacert "$SECONDARY_INPUTS/ca.crt" cat snapshot "$FULL_SNAPSHOT_ID"
  restic --cacert "$SECONDARY_INPUTS/ca.crt" restore "$FULL_SNAPSHOT_ID" --target "$RESTORE_DIR"
)
```

For application recovery, use the consumer's reconstruction procedure and verify its data/identity. A native file restore alone is not application acceptance. The presentation command snapshots --json can omit unreadable objects with a warning; use strict list/cat inventory when diagnosing damaged history.

## Replace an endpoint on fresh storage

Starting condition: independently retained configuration, original primary credentials and a verified usable secondary for every declared repository. Supply a target cluster, fresh namespace/claim and capacity. Authorize interruption, accepted loss, final-write handling and retirement first. A second namespace on the same host is not provider-loss protection. Acquire the target package before interrupting the source; use its supported native transition, not an assumed downgrade path.

Keep the source's recorded chart and TLS settings through its final chart-backed operation. The target preparation below retains legacy TLS settings separately before removing the obsolete field from the shared service configuration; it does not change the source's issuer or certificate.

For a reachable source, [prepare its chart-backed operations](#prepare-chart-backed-operations), stop consumer publication and finish/verify final secondary copies before the endpoint stop. Preserve logs and confirm current-generation drainage. For a lost source, reconstruct from independently retained inputs without contacting it. The operator owns source isolation, production activation and handling a returning source, including disaster recovery, under the contract's [responsibility boundaries](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#responsibility-boundaries) and [service authority and promotion](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#service-authority-and-promotion). Unreachability and DNS changes do not isolate a source. If isolation is unresolved, keep production activation blocked; the target package neither discovers nor retires the predecessor nor proves its exclusion.

For a new replacement target, resolve latest stable once while the source remains selected, check its supported input history and retain that target for the whole operation. Reuse a matching package entry; select an unused key only for a different artifact:

```bash
export TARGET_PACKAGE=restic-replacement
mkdir -p "$WORK_DIR/packages"
TARGET_STAGE=$(mktemp -d "$WORK_DIR/packages/.restic.XXXXXX")
helm pull oci://ghcr.io/bartlapp/bartl-restic --untar --untardir "$TARGET_STAGE"
export TARGET_VERSION
TARGET_VERSION=$(helm show chart "$TARGET_STAGE/bartl-restic" | yq -er '.version')
printf 'Target procedure: https://github.com/bartlapp/bartl-restic/blob/v%s/README.md\nTarget release: https://github.com/bartlapp/bartl-restic/releases/tag/v%s\n' "$TARGET_VERSION" "$TARGET_VERSION"
yq -e '.spec.versions[] | select(.name == "v1alpha2" and .served == true) |
  .schema.openAPIV3Schema.properties.spec.properties.running.type == "boolean"' \
  "$TARGET_STAGE/bartl-restic/crds/resticapplications.yaml" >/dev/null || {
  printf '%s\n' 'Stop: target stable does not provide the required lifecycle interface. Use its matching procedure; do not interrupt the source.' >&2
  exit 1
}
jq -e '.definitions.service.properties |
  type == "object" and has("tlsSecret") and (has("tls") | not)' \
  "$TARGET_STAGE/bartl-restic/interface.schema.json" >/dev/null || {
  printf '%s\n' 'Stop: target stable does not provide the required Secret-only TLS interface. Use its matching prior procedure; do not interrupt the source.' >&2
  exit 1
}
MATCHING_PACKAGE=$(yq -o=json '.packages // {}' "$VALUES" |
  jq -r --arg version "$TARGET_VERSION" '[to_entries[] |
    select(.value.chart == "oci://ghcr.io/bartlapp/bartl-restic" and .value.version == $version) | .key][0] // empty')
if [ -n "$MATCHING_PACKAGE" ]; then TARGET_PACKAGE="$MATCHING_PACKAGE"; fi
```

### Retire the reachable source

This block operates a reachable source already using the required lifecycle API. For an older source, use its release-bound stop/removal interface and recorded chart, preserving the source directory and identities for target preparation below. For an already retired or lost source, skip these source commands; the operator handles source isolation independently. Final required copies from a reachable source must already be verified; stop ends active copies.

```bash
export SOURCE_DEPLOYMENT="$DEPLOYMENT"
export SOURCE_DIR="$INSTALL_DIR"
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch resticapplication/backup-restic \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=30m
yq -i '.operations.deployments[strenv(DEPLOYMENT)].ingressEnabled = false' "$VALUES"
helm upgrade "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" --reset-values -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait ingressroutetcp/backup-restic \
  --for=delete --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Stopped" and .status == "True" and .observedGeneration == $g)'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,cronjobs
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json > "$SOURCE_DIR/source-pvc.json"
```

Require the source route absent and all endpoint/lifecycle/copy processes gone before target activation; prevent automation from restarting them. Keep the source claim intact. For a lost source, enter the retained installation root and select the source key and independently recovered local input directory explicitly:

```bash
export SOURCE_DEPLOYMENT=restic
export SOURCE_DIR="$WORK_DIR/clusters/cluster-1/applications/restic"
```

Its `protected/` files must already be restored from independent custody. No source API connection is needed. These assignments select the retained local inputs in place of the reachable-source block; they do not establish source isolation.

### Prepare the target

Choose the target and independently recovered secondary reader directory. Under `SECONDARY_INPUTS`, each local repository name selects a directory containing the surviving endpoint's `username`, `restPassword`, `password` and `ca.crt`.

Before creating the target, inspect the retained repository and replication destinations:

```bash
INSTANCE=$(yq -er '.deployments[strenv(SOURCE_DEPLOYMENT)].instance' "$VALUES")
export INSTANCE
yq '.services[strenv(INSTANCE)] | pick(["repositories", "replication"])' "$VALUES"
export TLS_BEFORE="$SOURCE_DIR/tls-before-replacement.yaml"
if [ ! -e "$TLS_BEFORE" ] && yq -e '.services[strenv(INSTANCE)] | has("tls")' "$VALUES" >/dev/null; then
  (
    set -o noclobber
    yq '.services[strenv(INSTANCE)] | pick(["tls"])' "$VALUES" > "$TLS_BEFORE"
  )
fi
yq -i 'del(.services[strenv(INSTANCE)].tls)' "$VALUES"
```

The source's final chart operation must be complete before this removal. Keep `tls-before-replacement.yaml` independently available throughout replacement and any authorized source return; a retry must reuse it, not overwrite it with already changed settings. For an older source, the saved settings remain inputs to its selected prior procedure. If this file exists, restore only its saved TLS field before that procedure runs another old-chart operation: select the source's workstation context, export `TLS_BEFORE="$SOURCE_DIR/tls-before-replacement.yaml"` and run `yq -i '.services[strenv(INSTANCE)].tls = load(strenv(TLS_BEFORE)).tls' "$VALUES"`. This is not permission to reactivate a source after the target accepted new work.

For every repository, keep its existing `recovery` binding if it already identifies the selected surviving history and reader Secret. For a missing binding or an intentionally changed source, select the actual destination below. Read host and repository from the retained replication destination or the surviving endpoint's supplied inventory; do not derive the remote repository name from the local name. Repeat only for repositories whose binding needs selection:

```bash
export REPOSITORY=records
export RECOVERY_HOST=secondary.example.org
export RECOVERY_REPOSITORY=records-secondary
export RECOVERY_SECRET=records-secondary-reader
yq -e '.services[strenv(INSTANCE)].repositories[] | select(.name == strenv(REPOSITORY))' "$VALUES"
yq -i '(.services[strenv(INSTANCE)].repositories[] | select(.name == strenv(REPOSITORY))).recovery = {
  "host": strenv(RECOVERY_HOST), "repository": strenv(RECOVERY_REPOSITORY),
  "credentialsSecret": strenv(RECOVERY_SECRET)
}' "$VALUES"
```

Verify reader access to each selected history through [Recover from the secondary](#recover-from-the-secondary), using that binding and its protected reader files. The target block below consumes these retained choices unchanged. Keep replication configuration unchanged until this replacement finishes.

```bash
{
export DEPLOYMENT=restic-replacement
export TARGET_CLUSTER=cluster-2
export TARGET_NAMESPACE=backup-recovery
export CAPACITY=20Gi
export SECONDARY_INPUTS=/protected/secondary/readers
export SOURCE_DEPLOYMENT SOURCE_DIR
INSTANCE=$(yq -er '.deployments[strenv(SOURCE_DEPLOYMENT)].instance' "$VALUES")
export INSTANCE
TARGET_DIR="$WORK_DIR/clusters/$TARGET_CLUSTER/applications/$INSTANCE/deployments/$DEPLOYMENT"
mkdir -p "$TARGET_DIR" "$WORK_DIR/packages/$TARGET_PACKAGE"
export REPLICATION_BEFORE="$SOURCE_DIR/replication-before-replacement.yaml"
if [ ! -e "$REPLICATION_BEFORE" ]; then
  (
    set -o noclobber
    yq '.services[strenv(INSTANCE)] | pick(["replication"])' "$VALUES" > "$REPLICATION_BEFORE"
  )
fi
yq -e '.packages[strenv(TARGET_PACKAGE)] == null or
  (.packages[strenv(TARGET_PACKAGE)].version == strenv(TARGET_VERSION) and
   .packages[strenv(TARGET_PACKAGE)].chart == "oci://ghcr.io/bartlapp/bartl-restic")' "$VALUES" >/dev/null
yq -i '
  .deployments[strenv(DEPLOYMENT)] = {
    "instance": strenv(INSTANCE), "cluster": strenv(TARGET_CLUSTER),
    "namespace": strenv(TARGET_NAMESPACE), "release": "backup", "package": strenv(TARGET_PACKAGE)
  } |
  .packages[strenv(TARGET_PACKAGE)] = (.packages[strenv(TARGET_PACKAGE)] // {
    "version": strenv(TARGET_VERSION), "chart": "oci://ghcr.io/bartlapp/bartl-restic"
  }) |
  .operations.deployments[strenv(DEPLOYMENT)] = {"ingressEnabled": true} |
  (.services[strenv(INSTANCE)].replication[]?.suspend) = true
' "$VALUES"
(
  set -o noclobber
  printf 'source_env ../../../../.envrc\nload_deployment "%s"\n' "$DEPLOYMENT" > "$TARGET_DIR/.envrc"
)
if [ ! -d "$WORK_DIR/packages/$TARGET_PACKAGE/$TARGET_VERSION" ]; then
  mv "$TARGET_STAGE/bartl-restic" "$WORK_DIR/packages/$TARGET_PACKAGE/$TARGET_VERSION"
fi
rm -r "$TARGET_STAGE"
direnv allow "$TARGET_DIR"
cd "$TARGET_DIR"
}
```

At the next prompt, the replacement is selected. Keep `SOURCE_DIR`, `SECONDARY_INPUTS` and `CAPACITY` in this shell; do not rerun creation on a partially prepared target. The temporary replication file belongs to this replacement operation and stays in the independently retained source-input directory. A retry on another empty target reuses it rather than capturing already suspended settings. In a fresh shell, select the same `SOURCE_DIR` before restoring replication.

```bash
helm template "$RELEASE" "$CHART" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/restic-connections.yaml"
RESTIC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/restic-connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/restic-connections.yaml")
CLAIM=$(yq -er '.storage.claims[strenv(INSTANCE)].repository.claimName' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" get nodes,storageclass
kubectl --context "$KUBE_CONTEXT" create namespace "$NS"
kubectl --context "$KUBE_CONTEXT" -n "$NS" create -f - <<EOF
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: $CLAIM
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: $CAPACITY
EOF
cp -R "$SOURCE_DIR/protected" "$INSTALL_DIR/protected"
while IFS= read -r REPOSITORY; do
  export REPOSITORY
  directory="$INSTALL_DIR/protected/repositories/$REPOSITORY"
  AUTH=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].authSecret' "$INSTALL_DIR/restic-connections.yaml")
  KEY=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].passwordSecret' "$INSTALL_DIR/restic-connections.yaml")
  ADMIN=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].adminSecret' "$INSTALL_DIR/restic-connections.yaml")
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$AUTH" --from-file=htpasswd="$directory/htpasswd"
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$KEY" --from-file=password="$directory/password"
  printf admin > "$directory/admin.username"
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$ADMIN" \
    --from-file=username="$directory/admin.username" --from-file=restPassword="$directory/admin.restPassword" \
    --from-file=password="$directory/password" --from-file=ca.crt="$INSTALL_DIR/protected/ca.crt"
  RECOVERY_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].recovery.secretName' "$INSTALL_DIR/restic-connections.yaml")
  RECOVERY_INPUTS="$INSTALL_DIR/protected/credentials/$RECOVERY_SECRET"
  mkdir -p "$RECOVERY_INPUTS"
  cp "$SECONDARY_INPUTS/$REPOSITORY/"{username,restPassword,password,ca.crt} "$RECOVERY_INPUTS/"
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$RECOVERY_SECRET" \
    --from-file="$RECOVERY_INPUTS/"
done < <(yq -r '.backup.providers[strenv(INSTANCE)].repositories | keys | .[]' "$INSTALL_DIR/restic-connections.yaml")
```

Use original primary encryption/authentication inputs for the reconstructed endpoint; never replace existing-history keys. Each recovery Secret supplies the secondary's separate reader/key/CA. Restore declared replication destination Secrets from their independently retained files before enabling their schedules; do not send admin credentials to copy workers.

Compare target PVC UID/backing PV against retained source identities: storage must be independent. Do not copy ownership annotations, failed-state markers or the source namespace's certificate Secret.

If `"$SOURCE_DIR/tls-before-replacement.yaml"` exists, inspect its retained `tls.managed` and `tls.acmeServer` choices. Where the old chart owned issuance, carry its ACME server into Base's cluster preparation rather than choosing a different CA:

```bash
export TLS_BEFORE="$SOURCE_DIR/tls-before-replacement.yaml"
if [ -f "$TLS_BEFORE" ] && yq -e '.tls.managed != false' "$TLS_BEFORE" >/dev/null; then
  export ACME_SERVER
  ACME_SERVER=$(yq -er '.tls.acmeServer // "https://acme-v02.api.letsencrypt.org/directory"' "$TLS_BEFORE")
fi
```

The fallback is the old chart's production default. `managed: false` means only that the old chart did not own issuance. Retain the independently administered issuer or certificate supplier, including separately managed cert-manager issuance, unless a change of ownership is explicitly selected. Its CA choice comes from that owner's retained configuration, not the unused chart `acmeServer` setting. An existing target ClusterIssuer must already match the selected ACME server; do not silently change a shared issuer's CA.

Prepare the target TLS Secret before installation, using this target's namespace, context, rendered TLS Secret and unchanged hostname. Use [Prepare the endpoint certificate](#prepare-the-endpoint-certificate) for Base issuance or supplied certificate files. For an independently administered issuer, follow its retained target-preparation procedure and wait for its ready certificate and Secret in the target namespace; do not switch it to manual Secret creation merely because the old chart used `managed: false`.

For the following production-hostname routing and enabled-target-route sequence, the operator must first confirm source isolation; the package's reconstruction itself does not require predecessor access or exclusion proof. Point the authorized hostname to the target ingress, inspecting the existing RRset before changing it:

```bash
kubectl --context "$KUBE_CONTEXT" -n kube-system get service traefik -o wide
INGRESS_IPV4=$(kubectl --context "$KUBE_CONTEXT" -n kube-system get service traefik -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
printf '%s -> %s\n' "$RESTIC_HOST" "$INGRESS_IPV4"
dig "$RESTIC_HOST" A +trace
dig @1.1.1.1 +short "$RESTIC_HOST" A
dig @8.8.8.8 +short "$RESTIC_HOST" A
```

Require authoritative/public DNS and no conflicting AAAA before HTTPS acceptance. Keep consumer publication stopped until acceptance. The target route is enabled for TLS and repository acceptance, not certificate issuance; the controller withholds repository serving until native reconstruction succeeds.

### Reconstruct and accept

Run [Create application intent](#create-application-intent) for this selected target with `INITIAL_RUNNING=true`. This is new target intent, independent of the source's stop. Then install static configuration and verify reconstruction:

```bash
helm install "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
JOB=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o jsonpath='{.status.operation.jobName}')
kubectl --context "$KUBE_CONTEXT" -n "$NS" logs "job/$JOB" > "$INSTALL_DIR/reconstruction.log"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json > "$INSTALL_DIR/reconstruction.json"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc -o json > "$INSTALL_DIR/target-pvc.json"
```

The worker copies chunker parameters and history, checks all destination data and verifies snapshot correspondence. Inspect the result against the authorized secondary inventory, restore an older point and compare contents, then perform a new writer/reader round-trip. Confirm reader/writer denial of destructive backup-content requests. A confirmed empty secondary permits initialization: Ready alone therefore does not prove recovery of expected history.

After acceptance, restore the independently retained destination credential Secrets from their named custody paths. Restore the exact previous replication configuration, including intentionally suspended copies and omitted defaults, then apply it to the replacement:

```bash
export REPLICATION_BEFORE="$SOURCE_DIR/replication-before-replacement.yaml"
while IFS= read -r COPY_SECRET; do
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$COPY_SECRET" \
    --from-file="$INSTALL_DIR/protected/credentials/$COPY_SECRET/"
done < <(yq -r '.credentials.bindings[strenv(INSTANCE)].replication[]?.destination.secretName' \
  "$INSTALL_DIR/restic-connections.yaml" | sort -u)
yq -i 'load(strenv(REPLICATION_BEFORE)) as $before |
  del(.services[strenv(INSTANCE)].replication) |
  .services[strenv(INSTANCE)] = (.services[strenv(INSTANCE)] * $before)' "$VALUES"
helm upgrade "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" --reset-values -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json |
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get cronjobs
```

Verify the restored schedules and suspension settings, then remove the temporary file with `rm "$REPLICATION_BEFORE"` and resume consumer publication. Keep this file available across shell/workstation changes until restoration succeeds; it is recovery-operation input, not a customer execution diary. Keep active deployment, selected recovery points and storage identities in the installation record. Source stop intent remains unchanged. If the target may have accepted new writes, do not simply reactivate the predecessor; establish authoritative history and reconcile explicitly.

Failed or interrupted native work leaves the target failed across restart/stop/start. Retain diagnostics, then retry ordinary reconstruction on another independent empty claim. Never clear markers/status, steal a PVC binding, disable locks or blindly unlock. Intact repositories take metadata verification without contacting recovery; absent local state selects recovery, and failed lookup/integrity never means empty history. Native backend retries can run for 15 minutes per operation; client timeout does not cancel them.

## Supported uninstall

Starting condition: [retained context loaded](#load-retained-context), retained configuration/credentials/history, authorized removal and no concurrent intent writer. Chart acquisition is not required. First confirm [operator-owned maintenance has ended](#maintenance-completion-and-interruption). Read the retained claim identity from the installation record or live CR before deleting it. Stop consumer publication and finish required replication before draining the endpoint. Export required logs first. Delete the application while its controller is alive, then uninstall Helm:

```bash
CLAIM=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o jsonpath='{.spec.existingClaim}')
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch resticapplication/backup-restic \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Stopped" and .status == "True" and .observedGeneration == $g)'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,cronjobs
```

Require no executing endpoint/lifecycle/copy Pods. An unavailable API or incomplete drain is not permission to remove the controller. Once confirmed:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" delete resticapplication/backup-restic --wait=true --timeout=3m
helm uninstall "$RELEASE" --kube-context "$KUBE_CONTEXT" -n "$NS" --wait --timeout=3m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc "$CLAIM"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get secrets
```

Finalization releases only this application's claim binding after confirmed drainage. Ordinary stop retains ownership. PVC, data, Secrets and shared CRD survive supported uninstall; failed work keeps the claim fenced. A timeout requires inspection, not finalizer removal.

### Reinstall retained state

Only after successful finalization/uninstall, with the same intact claim/configuration/Secrets and no failed markers or competing owner. First [prepare chart-backed operations](#prepare-chart-backed-operations) for this deployment; do not run **Inspect an installed endpoint**, since its application resource has deliberately been removed. Confirm that the retained TLS Secret still contains a valid certificate for the declared hostname; renew it through its external owner before reinstalling if necessary. Run [Create application intent](#create-application-intent) with explicitly selected `INITIAL_RUNNING=true` for this new CR, then reinstall:

```bash
helm install "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
```

Require unchanged repository identity/history, an old-point restore and a new backup. Do not recreate credentials or storage. Namespace deletion is a separate destructive decision: it deletes retained PVCs/Secrets and may destroy their storage. Never delete the shared CRD as application cleanup. Remove only authorized DNS/infrastructure after data disposition; [Remove the selected cluster](https://github.com/bartlapp/base-k3s/blob/main/README.md#remove-the-selected-cluster) is separate and destroys node-local data.

## Native maintenance

Use a separate trusted maintenance context on an operator-controlled host with native Restic 0.19.1 and jq. The administrator supplies the existing repository encryption key, `admin.restPassword` and validating `ca.crt` from protected custody. This is the same repository-scoped authority used for endpoint maintenance, not a grant to consumers: do not add admin credentials to the verification/recovery client or application inputs.

Size available RAM, local cache and temporary storage for the selected repository, and keep repository-side repack headroom. Writable directories alone do not establish capacity. Full checking reads all repository data and uses a fresh temporary cache; prune loads the index and retained trees and can stage repacked uploads locally. [Upstream tuning guidance](https://github.com/restic/restic/blob/v0.19.1/doc/047_tuning_parameters.rst#pack-size) relates temporary staging to pack size and backend concurrency, not a fixed total RAM/cache requirement. A small acceptance fixture does not size a larger repository.

First [load retained context](#load-retained-context) on the workstation and select one repository from its retained connection declaration; no chart acquisition or Job rendering is required:

```bash
export REPOSITORY=records
export REPOSITORY_URL
REPOSITORY_URL=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].repository' \
  "$INSTALL_DIR/restic-connections.yaml")
```

If the earlier procedure submitted detached maintenance Jobs, finish them or cancel each recorded invocation before switching. Inspect names and commands; do not delete unrelated capture/copy Jobs. On the workstation, for each selected old maintenance Job:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" get jobs
MAINTENANCE_JOB=REPLACE_WITH_RECORDED_JOB_NAME
kubectl --context "$KUBE_CONTEXT" -n "$NS" get job "$MAINTENANCE_JOB" -o yaml
kubectl --context "$KUBE_CONTEXT" -n "$NS" delete job "$MAINTENANCE_JOB" \
  --cascade=foreground --wait=true --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods \
  -l "batch.kubernetes.io/job-name=$MAINTENANCE_JOB" -o json |
  jq -e '.items | length == 0'
```

Require confirmed termination, not merely API deletion on an unreachable worker. Endpoint stop alone leaves queued Jobs executable after restart. Do not proceed while an old invocation's execution is unresolved.

On the maintenance host, use that resolved `REPOSITORY_URL` and supply the protected input directory and a working directory on storage with the required capacity. These paths are on that host, not implicitly on the workstation. Keep tracing off and stop at a failed command:

```bash
set -euo pipefail
export MAINTENANCE_INPUTS=/protected/records-maintenance
export MAINTENANCE_WORK=/working/records-maintenance
umask 077
mkdir -p "$MAINTENANCE_WORK/cache" "$MAINTENANCE_WORK/tmp"
export RESTIC_REPOSITORY="$REPOSITORY_URL"
export RESTIC_PASSWORD_FILE="$MAINTENANCE_INPUTS/password"
export RESTIC_REST_USERNAME=admin
export RESTIC_REST_PASSWORD="$(cat "$MAINTENANCE_INPUTS/admin.restPassword")"
export RESTIC_CACERT="$MAINTENANCE_INPUTS/ca.crt"
export RESTIC_CACHE_DIR="$MAINTENANCE_WORK/cache"
export TMPDIR="$MAINTENANCE_WORK/tmp"
```

Pause conflicting consumer/copy work without stopping the endpoint; maintenance needs its validating HTTPS service. Keep each native command attached and in the foreground, without a Kubernetes Job, scheduler, background shell or automatic replay. Both operations take native exclusive locks and never initialize or unlock implicitly.

### Check repository integrity

In the prepared maintenance context:

```bash
restic check --read-data
```

Require exit status zero and inspect the native result before resuming paused publication/copies.

### Delete an authorized recovery point

Starting condition: the prepared maintenance context, a selected full snapshot ID, and deletion authorized against that repository's retention and holds, including completion of its native prune if interrupted. Primary and secondary retention are independent; this operation does not delete the corresponding secondary point or prevent a later copy from recreating it.

```bash
export FULL_SNAPSHOT_ID=REPLACE_WITH_SELECTED_64_CHARACTER_ID
[[ "$FULL_SNAPSHOT_ID" =~ ^[a-f0-9]{64}$ ]]
restic cat snapshot "$FULL_SNAPSHOT_ID"
restic forget --prune "$FULL_SNAPSHOT_ID"
restic list snapshots > "$MAINTENANCE_WORK/snapshots-after.ids"
jq -Rse --arg id "$FULL_SNAPSHOT_ID" 'split("\n") | index($id) == null' \
  "$MAINTENANCE_WORK/snapshots-after.ids"
restic check
```

Require successful native forget/prune, the selected ID absent, the intended retained points present and a successful integrity check before resuming paused work. The package neither selects retention points nor schedules deletion.

### Maintenance completion and interruption

Before stopping or removing the endpoint, let every maintenance command finish, or interrupt it with Ctrl-C and wait for the native process to exit. SIGINT/SIGTERM cancel native work, but lock cleanup can still retry against an unavailable endpoint. Endpoint loss, a client timeout or a lost SSH session is not proof that execution ended. If the original terminal is unavailable, identify the exact process on its executor, signal it there and confirm it has terminated before proceeding; an unreachable executor leaves this unresolved.

Once foreground maintenance has exited and earlier detached Jobs have been removed as above, there is no scheduled invocation to revive on endpoint re-entry.

If a remaining lock blocks inspection, first establish that its holder has ended and exclude other users. Only then run native `restic unlock` to remove stale locks before inspecting inventory. A lock is not executable work; never disable locking or remove a lock merely because the endpoint was unavailable.

Inspect diagnostics before retrying. Native `forget --prune` removes the snapshot before pruning; an interrupted command may therefore have completed deletion without completing prune. Re-enter the same maintenance context after confirming the previous process has ended, then use `restic list snapshots` to establish the selected full ID's presence. If it remains, inspect the result before explicitly retrying that authorized `forget --prune`. If it is absent, finish the same authorized cleanup directly:

```bash
restic prune
restic check
```

Replaying `forget --prune` for an already absent snapshot does not run prune. Ordinary native prune preserves repository usability when interrupted; it does not roll back an authorized snapshot deletion. Never use unsafe no-space recovery as an automatic retry. See [upstream deletion/interruption semantics](https://github.com/restic/restic/blob/v0.19.1/doc/060_forget.rst) and [signal handling](https://github.com/restic/restic/blob/v0.19.1/cmd/restic/cleanup.go).

After maintenance and inspection are complete, leave this dedicated shell context rather than reusing its admin environment for verification or application work.

## Helm inputs and connections

[interface.schema.json](chart/interface.schema.json) defines static fields; [defaults.yaml](chart/defaults.yaml) supplies static defaults. Selecting `deployment` reads `deployments.<deployment>` and `packages.<package>`, checks the Helm target and chart version, then applies only `operations.deployments.<deployment>.ingressEnabled` over the selected service. Omission restores static defaults/derivation, maps merge by key, lists replace, and explicit false remains effective. Unknown selected-service fields fail; unrelated services/resources remain untouched. `running` and `replicas` are rejected in selected service values and deployment operation overrides. Restic supports one endpoint, not replica/database topology: only CR `spec.running` controls its runtime, defaulting true on new creation. Helm omits that field. Restic needs no resolved input. Without a deployment record, `instance` selects the service directly and its `release` can assert the chart version.

| Input under services.<instance> | Default or purpose |
| --- | --- |
| hostname | restic.<dns.root>; explicit override wins |
| release | Optional assertion matching the selected chart version |
| existingClaim, tlsSecret | repository, repository-tls; operator-owned |
| ingress.enabled, ingress.entryPoint | true, websecure; disabling routing does not disable native TLS/authentication |
| repositories | []; each name derives <name>-repository-auth/key/admin bindings |
| repositories[].recovery | Surviving host, repository and reader credentialsSecret |
| replication | Independent destinations, schedules, suspension and deadlines |

Render declarations offline with the verified chart:

```bash
helm template "$RELEASE" "$CHART" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/restic-connections.yaml"
RESTIC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/restic-connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/restic-connections.yaml")
CLAIM=$(yq -er '.storage.claims[strenv(INSTANCE)].repository.claimName' "$INSTALL_DIR/restic-connections.yaml")
```

Declarations expose HTTPS endpoint flags/hostname, repository URLs and auth/key/admin Secret names, credential requirements/bindings and the operator-owned claim. Recovery and replication credentials require username/restPassword/password/ca.crt; authentication uses htpasswd; encryption uses password. No declaration creates credentials, repositories or application captures.

## Qualification and maintenance

The [release records](https://github.com/bartlapp/bartl-restic/releases) own exact artifact/procedure identities, exercised behavior, evidence reuse and consequential limits. Use the record matching the selected package; historical evidence does not qualify changed paths.

### Qualification and test output

Use `go test ./...`, `node tests/chart.mjs` and `node --test tests/artifacts.test.mjs` for offline checks. Put native Restic 0.19.1 on PATH for `TestIdleLifecycleAddsFirstNativeRepository`; without it that case skips.

For manual qualification of a retained candidate archive before publication, supply its absolute path as `BARTL_RESTIC_CHART` and compare its SHA-256 with the independently retained checksum:

```bash
openssl dgst -sha256 "$BARTL_RESTIC_CHART"
```

Stop on mismatch. At **Prerequisites and release**, replace only the `helm pull` command with:

```bash
tar -xzf "$BARTL_RESTIC_CHART" -C "$CHART_STAGE"
```

Keep version detection and both interface guards unchanged. Continue at **Configure a new endpoint** with the selected qualification identity and isolated TLS inputs. This exercises the ordinary operator interface with exact candidate bytes, not the public download path. Keep this distinction in the release record; verify public acquisition separately after publication.

For replacement qualification with the same retained archive, run the target-acquisition block with its `helm pull` command replaced by:

```bash
tar -xzf "$BARTL_RESTIC_CHART" -C "$TARGET_STAGE"
```

Keep version detection, both interface guards and package-entry selection unchanged. This is candidate acquisition, not a different replacement procedure.

Cluster qualification requires an explicitly authorized disposable Hetzner cluster with a default StorageClass, registry access and enforced NetworkPolicy. Local Docker/Colima requires separate permission. Runners do not provision infrastructure or establish cleanup/cost.

```bash
export BARTL_RESTIC_LAB=hetzner
export KUBECONFIG=/private/lab-kubeconfig
export BARTL_RESTIC_IMAGE=REGISTRY/RETAINED_QUALIFICATION_IMAGE
node tests/lifecycle.mjs
node tests/kubernetes.mjs
node tests/replication.mjs
node tests/observation.mjs
```

Each runner creates a namespace, finalizes stopped applications before uninstall on success, then destroys disposable data separately. Failures retain diagnostics. Keep the controller alive through finalization. The observation runner needs API Service/EndpointSlice and node-address reads and a temporary root probe with NET_ADMIN; it isolates API traffic while authenticated clients remain available. Require actual failed API requests, unchanged established endpoint identity with a new byte-correct backup/restore, refused fresh HTTPS admission and confirmed controller-owned drainage, not guard log text or merely configured isolation.

Output defaults to an external private temporary directory. `BARTL_RESTIC_EVIDENCE_DIR` selects another external path; checkout paths and symlink aliases are rejected. `raw.json` holds redacted diagnostics; `qualification.json` holds selected results and source provenance. Provenance records run-start HEAD, dirty state and hashes of implementation, build and test files; a dirty run qualifies those bytes, not HEAD alone. Keep raw artifacts outside Git and put exact artifacts, concise results, limits and cleanup/budget outcome in the release/integration record. Do not add session reports.

Exercise the current candidate's supported retained-state removal/reinstall with its exact packaged chart and digest-pinned image:

```bash
BARTL_RESTIC_REUSE=1 BARTL_RESTIC_CHART="$BARTL_RESTIC_CHART" BARTL_RESTIC_IMAGE="$BARTL_RESTIC_IMAGE" \
  node tests/uninstall.mjs
```

This checks preserved repository identity/history, old-point restore, new backups, contender exclusion, stale-worker refusal, finalization, same-PVC reinstall and separate data destruction. It does not adopt old management resources.

## Release maintenance

Publish immutable public OCI packages under `ghcr.io/bartlapp`, independently of private source access. Never overwrite released versions or silently change visibility/team access.

1. Inspect live repository policy/access and package authority before authorized remote writes. Publication needs `write:packages`; new public package visibility requires explicit approval and an administrator.
2. Commit release changes separately. Build on an authorized Hetzner host with `Dockerfile`, `--platform linux/amd64`, `--provenance=false`, `--build-arg VERSION=VERSION` and `--build-arg REVISION=FULL_SOURCE_SHA`. Retain source and OCI archives outside Git.
3. Set chart version and pin the retained image manifest digest. Stage `chart/` with root LICENSE/NOTICE, then package once. Retain the chart archive and checksum.
4. Publish those retained bytes with digest preservation and isolated temporary credentials. Do not rebuild/repackage between qualification and publication.
5. With empty registry credentials, acquire chart/image, verify identities and smoke-install on an authorized disposable Hetzner cluster. Check current-generation admission, authenticated backup/restore, stop/start and actual runtime image IDs.
6. Record artifacts, concise evidence, limits and cleanup/budget outcome in the release/integration record. Use the permitted integration workflow, preserve independently referenced evidence versions, retain raw output externally and remove disposable infrastructure.

Original code/configuration use [Apache-2.0](LICENSE); documentation uses CC-BY-4.0 as stated in [NOTICE](NOTICE). Upstream components retain their own terms.

## Sources

- [Restic: copying repositories](https://restic.readthedocs.io/en/stable/045_working_with_repos.html#copying-snapshots-between-repositories).
- [rest-server 0.14.0](https://github.com/restic/rest-server/blob/v0.14.0/README.md).
- [Restic 0.19.1 copy/locks](https://github.com/restic/restic/blob/v0.19.1/cmd/restic/cmd_copy.go), [retry defaults](https://github.com/restic/restic/blob/v0.19.1/internal/global/global.go) and [strict object inventory](https://github.com/restic/restic/blob/v0.19.1/cmd/restic/cmd_list.go).
