# Bartlized Restic backend

Authenticated HTTPS repositories with native repository-scoped append-only access for both backup and recovery, independent replication and automatic endpoint reconstruction. Applications own consistent capture and application recovery; this package connects native repository operations to durable running intent.

New endpoint: follow the recipe below. Existing endpoint: [resume access](#resume-an-existing-deployment), then choose an operation. Run workstation Bash, keep tracing off and stop at a failed command. Creation is not a replay or partial-state repair procedure.

- [Install a new endpoint](#prerequisites-and-release)
- [Resume an existing deployment](#resume-an-existing-deployment)
- [Stop and start](#stop-and-start)
- [Add a repository](#add-a-repository) and [connect an application](#connect-an-application)
- [Replicate](#scheduled-replication), [recover files](#recover-from-the-secondary) or [replace the endpoint](#replace-an-endpoint-on-fresh-storage)
- [Remove/reinstall](#supported-uninstall) and [maintain repositories](#native-maintenance)

## Prerequisites and release

Use the [operator tools](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#check-the-workstation), plus Apache `htpasswd` for bcrypt transport credentials. Repository acceptance and manual recovery need a native [Restic client](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-workstation.md#verification-and-recovery-clients) and jq on an operator-controlled client with HTTPS access, the repository's credentials, independent encryption key and validating CA bundle. Supply an amd64 Kubernetes cluster with registry egress, enforced NetworkPolicy and ReadWriteOnce storage supporting POSIX permissions, locking, atomic rename and fsync. Allocate repository, copy and reconstruction headroom. The supported [Base](https://github.com/bartlapp/base-k3s/blob/main/README.md) profile uses Traefik in `kube-system`, labelled `app.kubernetes.io/name=traefik`, with the `websecure` entrypoint. HTTPS terminates there; NetworkPolicy admits HTTP port 8000 only from those ingress Pods. Cluster/node administrators remain trusted. Equivalent clusters must provide that ingress profile and isolation. Public HTTP-01 access is unnecessary: prepare TLS separately through DNS-01 or supply a certificate.

The supported profile retains Traefik's default 60-second request-read timeout. This limits each HTTP upload, not the complete backup; a progressing request can still exceed it. Restic normally targets 16 MiB packs, not a strict maximum object size. If a required workload encounters upload timeouts, inspect the actual request size, bandwidth and concurrent transfers before changing native pack/connection settings or ingress policy. Keep TLS verification enabled. See [Restic tuning](https://restic.readthedocs.io/en/stable/047_tuning_parameters.html) and [Traefik entrypoint timeouts](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/).

Start with the cluster's version-1 installation record, complete resource references and retained access supplied by Base or its administrator.

This procedure requires `ResticApplication` `v1alpha2` with CR-owned `spec.running`, endpoint-level `authSecret` and ingress-owned TLS. It uses rest-server 0.14.0 and Restic 0.19.1 with immutable runtime images.

Use direnv-hooked Bash and the prepared cluster directory. For an external cluster, use the shared [supplied cluster access](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#use-supplied-cluster-access) procedure; no Hetzner machine fields are needed.

Enter the installation and cluster selected during prerequisite preparation:

```bash
cd "${WORK_DIR:?Select the installation first}/clusters/${CLUSTER_ID:?Select the cluster first}"
```

Wait for the next prompt so direnv loads the selected cluster access. Acquire the latest stable chart once and check its required interfaces:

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
  "$CHART_STAGE/bartl-restic/crds/resticapplications.yaml" >/dev/null
jq -e '.definitions.service.properties |
  type == "object" and has("authSecret") and has("tlsSecret") and (has("tls") | not)' \
  "$CHART_STAGE/bartl-restic/interface.schema.json" >/dev/null
```

Retain the resolved chart/version and matching procedure with the installation configuration; operation and resumption reuse that selection. Independently retain configuration, history and keys outside the covered failure domain. Before relying on backups, agree data-loss/interruption limits, source retirement, primary/secondary retention, holds, capacity and responsibility for alerts, integrity checks and restore exercises.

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
yq -e '.deployments[strenv(DEPLOYMENT)] == null' "$VALUES" >/dev/null
yq -e '.services[strenv(INSTANCE)] == null' "$VALUES" >/dev/null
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

For an idle endpoint, set `repositories: []` in the newly created service entry and supply an empty native password file; it denies all authentication. Set optional hostname, claim, authentication Secret, TLS Secret or routing [inputs](#helm-inputs-and-connections) before rendering.

Wait for the next prompt so direnv loads the deployment and normalized `CHART` path, then render declarations:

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

Create the authorized A record at your DNS provider; inspect ownership before changing an existing record and correct conflicting AAAA records. Require authoritative and public answers reaching this ingress before HTTPS acceptance. Traefik terminates ordinary HTTPS; rest-server itself authenticates every backend request and enforces repository isolation and append-only access. No proxy authorization rule is involved.

For hosting.de, set `DNS_HOST="$RESTIC_HOST"` and `DNS_IPV4="$INGRESS_IPV4"` in this shell and complete Base's [initial service-DNS procedure](https://github.com/bartlapp/base-k3s/blob/main/README.md#prepare-service-dns), including publication verification. Reuse the authorized zone and separate operator credential, then return here for TLS. For other selected providers, use their native record interface with the same ownership boundaries.

### Prepare the endpoint certificate

The namespace must exist. In the workstation shell, retain `KUBE_CONTEXT`, `NS` and the rendered `TLS_SECRET`, and set the application hostname:

```bash
export TLS_HOST="$RESTIC_HOST"
export KUBE_CONTEXT NS TLS_SECRET
```

For automated issuance, follow Base's [DNS-01 cluster preparation](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-dns-01-issuance) for your DNS provider, then [prepare an application certificate](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-an-application-certificate) with these shell inputs. Continue after its Certificate is Ready and the declared TLS Secret exists. Issuance does not require enabling application ingress.

Alternatively, supply an independently issued certificate/key covering `TLS_HOST` and create the declared Secret below. This path does not require cert-manager:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret tls "$TLS_SECRET" \
  --cert="$INSTALL_DIR/tls/fullchain.pem" --key="$INSTALL_DIR/tls/key.pem"
```

Supply a validating CA bundle at `INSTALL_DIR/protected/ca.crt`.

### Prepare repository inputs

This checkpoint prepares credentials only; it performs no Kubernetes writes. Each declared repository requires its own independent encryption `password` and transport `restPassword`. The `username` is the rendered repository username, not another secret. Recovered history uses the retained encryption key unchanged; never run new-key generation for recovery.

With the installation's selected sibling `pass` store, declare both protected-input bindings before plaintext exists. For each repository, run this selection block first with `INPUT_KEY=password`, then with `INPUT_KEY=restPassword`:

```bash
set +x
set -euo pipefail
export INPUT_KEY="${INPUT_KEY:-password}"
case "$INPUT_KEY" in
  password) INPUT_SUFFIX=password ;;
  restPassword) INPUT_SUFFIX=rest-password ;;
  *) exit 1 ;;
esac
export INPUT_ID="$INSTANCE-$REPOSITORY-$INPUT_SUFFIX"
export INPUT_OWNER_KIND=service INPUT_OWNER_ID="$INSTANCE"
export INPUT_PURPOSE="Restic $REPOSITORY $INPUT_KEY"
export INPUT_FILE="$INSTALL_DIR/protected/repositories/$REPOSITORY/$INPUT_KEY"
INPUT_ENTRY=$(INPUT="$INPUT_ID" yq -r '.protectedInputs[strenv(INPUT)].credential.passEntry // ""' "$VALUES")
export INPUT_ENTRY
```

For each selection, follow [Retain a protected input](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#retain-a-protected-input), skipping its interactive selection block and keeping these variables for binding validation. Select an explicit store entry only if no binding exists. Use its **Generate a genuinely new secret** branch only for a genuinely new credential; use its import branch for externally supplied files. Existing bindings/entries are retrieved, never regenerated or overwritten. After declaring the complete set below, follow shared [retrieval](https://github.com/bartlapp/bartl-app/blob/main/docs/installation-access.md#retrieve-protected-inputs), retaining `REQUIRED_INPUTS` and selecting each name as `INPUT` for its source/destination and decryption blocks. Retrieval silently verifies and reuses matching existing working files and decrypts only missing files, so adding a repository does not replace existing credentials:

```bash
REQUIRED_INPUTS=()
while IFS= read -r name; do
  REQUIRED_INPUTS+=("$INSTANCE-$name-password" "$INSTANCE-$name-rest-password")
done < <(yq -r '.services[strenv(INSTANCE)].repositories[].name' "$VALUES")
```

An idle endpoint has no repository secrets; skip retrieval for that empty set. All other declared repositories require both bindings, including when reconstructing the workstation. Supplied recovery/replication credentials are separate retained inputs listed in [Retain operating and recovery inputs](#retain-operating-and-recovery-inputs); they must not be generated from the local repository's credentials.

For standalone operation without `pass`, supply these same two files per repository from independently decryptable custody. Only for genuinely new repositories, native generation is:

```bash
(
  set -euo pipefail
  umask 077
  directory="$INSTALL_DIR/protected/repositories/$REPOSITORY"
  mkdir -p "$directory"
  test ! -e "$directory/password" && test ! -L "$directory/password" || exit 1
  test ! -e "$directory/restPassword" && test ! -L "$directory/restPassword" || exit 1
  set -o noclobber
  for key in password restPassword; do
    openssl rand -hex 32 | tr -d '\n' > "$directory/$key"
  done
)
```

Retain and verify independent custody before using these files. Do not run generation over supplied credentials or recovered history.

### Reconstruct endpoint authentication

The native bcrypt `htpasswd` file is derived from the selected repository transport credentials, not an independently maintained credential source. Reconstruct it for the complete declared repository set (empty means deny all). This refuses missing credentials and publishes only a completed file. It also derives each public username from the rendered declaration:

```bash
(
  set +x
  set -euo pipefail
  umask 077
  mkdir -p "$INSTALL_DIR/protected"
  TEMP_AUTH=$(mktemp "$INSTALL_DIR/protected/htpasswd.XXXXXX")
  trap 'rm -f "$TEMP_AUTH"' EXIT
  yq -r '.services[strenv(INSTANCE)].repositories[].name' "$VALUES" > "$TEMP_AUTH.names"
  trap 'rm -f "$TEMP_AUTH" "$TEMP_AUTH.names"' EXIT
  while IFS= read -r name; do
    directory="$INSTALL_DIR/protected/repositories/$name"
    test -s "$directory/password" && test -s "$directory/restPassword" || exit 1
    export SELECTED_REPOSITORY="$name"
    username=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(SELECTED_REPOSITORY)].username' \
      "$INSTALL_DIR/restic-connections.yaml")
    printf '%s' "$username" > "$directory/username"
    htpasswd -iB "$TEMP_AUTH" "$username" < "$directory/restPassword"
  done < "$TEMP_AUTH.names"
  test ! -L "$INSTALL_DIR/protected/htpasswd"
  mv "$TEMP_AUTH" "$INSTALL_DIR/protected/htpasswd"
)
```

### Create runtime credential copies

Only after all declared inputs are retained and verified, create each repository's encryption Secret:

```bash
(
  set -euo pipefail
  while IFS= read -r REPOSITORY; do
    export REPOSITORY
    directory="$INSTALL_DIR/protected/repositories/$REPOSITORY"
    KEY=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].passwordSecret' "$INSTALL_DIR/restic-connections.yaml")
    kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$KEY" --from-file=password="$directory/password"
  done < <(yq -r '.services[strenv(INSTANCE)].repositories[].name' "$VALUES")
)
```

After preparing all declared repositories (or none for an idle endpoint), create the single authentication Secret:

```bash
AUTH=$(yq -er '.credentials.bindings[strenv(INSTANCE)].authentication.secretName' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$AUTH" \
  --from-file=htpasswd="$INSTALL_DIR/protected/htpasswd"
```

`--private-repos --append-only` supplies the protection boundary. A repository's account can read, add backups and manage native locks, but cannot overwrite or delete backup contents. There is no separate restore-reader role or HTTP administrator. Native locks coordinate cooperative clients, not malicious holders; never disable locking or blindly unlock. Rest-server permits a user's subrepositories too; this does not grant access to another user's repository.

For a **new secondary endpoint only**, give its repository a recovery source before first installation. Use a distinct instance, hostname, namespace and claim; its own encryption key remains independent. Supply the primary repository's append-only `username`, `restPassword`, `password` and `ca.crt`, not administrative access:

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

The native worker initializes new repositories; do not run `restic init` yourself. An idle endpoint still needs its empty authentication Secret, but no repository encryption key.

### Create application intent

Create a new application once with explicit intent. Select `INITIAL_RUNNING=false` for an initially stopped endpoint. Replacement and retained-state reinstall select new intent, never copy the source CR. If the cluster-wide CRD cannot support the target and all remaining controllers, use a new cluster.

```bash
export INITIAL_RUNNING=true
kubectl --context "$KUBE_CONTEXT" get crd resticapplications.restic.bartl.sh \
  --ignore-not-found -o json > "$INSTALL_DIR/installed-crd.json"
if [ -s "$INSTALL_DIR/installed-crd.json" ]; then
  jq -e 'any(.spec.versions[]; .name == "v1alpha2" and .served and .storage and
    .schema.openAPIV3Schema.properties.spec.properties.authSecret.type == "string")' "$INSTALL_DIR/installed-crd.json"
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

Helm patches static changes and removals against its previous manifest, leaving live `running` untouched. Unchanged values do not undo direct CR edits; restore those explicitly.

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

Helm waits for controller infrastructure, not application acceptance. Native condition waits check the observed generation against the live object; the JSON check also verifies acknowledgement. An initially stopped endpoint must have no executing endpoint/lifecycle/copy Pods. For running endpoints require current-generation Ready and trusted HTTPS. An idle endpoint rejects unauthenticated requests with HTTP 401:

```bash
curl --silent --show-error -o /dev/null -w '%{http_code}\n' "https://$RESTIC_HOST/"
```

### Certificate renewal

Keep issuance and renewal with the certificate's external owner. Traefik adopts the configured TLS Secret without restarting rest-server or changing repository admission, native work or intentional stop. Verify the new leaf certificate at the real HTTPS endpoint using Base's [renewal check](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#check-renewal-and-endpoint-adoption), with normal hostname and chain verification. Existing transfers must finish successfully; a Certificate Ready condition alone does not establish endpoint adoption.

### Verify repository access from a client

For a populated endpoint, run this round-trip on the selected verification host. It checks the public HTTPS interface, not application-consistent capture. Never substitute direct access to the backend's volume. The [reference qualification](https://github.com/bartlapp/bartl-app/blob/main/docs/reference-installation/verification.md#verify-a-repository) uses the prepared operator workstation as this client.

Supply that repository's `username`, `restPassword`, independent encryption `password` and `ca.crt` in a protected directory on the client. Do not grant storage or cluster-administrator access. Select its URL from the endpoint declaration and the absolute client input directory. Keep calling-procedure inputs when already supplied:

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
  export RESTIC_REST_USERNAME="$(cat "$directory/username")"
  export RESTIC_REST_PASSWORD="$(cat "$directory/restPassword")"
  work=$(mktemp -d "$directory/roundtrip.XXXXXX")
  printf 'Standalone backup acceptance\n' > "$work/input"
  restic --cacert "$directory/ca.crt" backup "$work/input" --json > "$work/backup.jsonl"
  snapshot=$(jq -ers '[.[] | select(.message_type == "summary")][0].snapshot_id' "$work/backup.jsonl")
  restic --cacert "$directory/ca.crt" snapshots "$snapshot"
  restic --cacert "$directory/ca.crt" restore "$snapshot" --target "$work/restored"
  cmp "$work/input" "$work/restored${work}/input"
  rm -r "$work"
)
```

Keep the point until retention authorizes deletion. Hand consumers only their repository URL, append-only transport credential, encryption key and validating CA. Transport credentials alone cannot decrypt history.

Return to the workstation's selected deployment for package operations. Application capture/reconstruction uses packaged native workers. [Repository maintenance](#native-maintenance) uses separately protected filesystem access and native commands, never the application-facing HTTP endpoint.

### Retain operating and recovery inputs

Keep `installation.yaml` and the direnv deployment context file (`.envrc`). Protect the following files independently of the endpoint; runtime Kubernetes Secrets are copies, not their sole custody:

| Files relative to `INSTALL_DIR`                                              | Scope and consumer                                                                                            |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `protected/repositories/<name>/password`                                     | Instance-wide repository encryption key; native workers and scoped consumers.                                 |
| `protected/repositories/<name>/restPassword`                                 | Retained repository-scoped append-only transport credential; `username` and `protected/htpasswd` are derived. |
| `protected/ca.crt`                                                           | Trust bundle used by native clients and credential Secrets.                                                   |
| `tls/{fullchain.pem,key.pem}`                                                | Independently supplied deployment certificate/key, when used instead of target-side issuance.                 |
| `protected/credentials/<secretName>/{username,restPassword,password,ca.crt}` | Supplied recovery or replication inputs, keyed by their retained Secret name.                                 |

Materialize supplied recovery and replication inputs at `protected/credentials/<secretName>/`, using each declaration's retained `credentialsSecret`. Retrieve all four files independently; do not infer one endpoint's key or transport credential from another. Keep chart caches, rendered declarations, logs and plaintext files out of Git.

Keep an independently decryptable custody copy of this complete input set, the selected immutable chart/images, cluster access, DNS authorization and secondary history outside the primary failure/admin domain. No `pass` installation is required: use the customer-authorized encrypted store or offline encrypted medium and document how its successor retrieves the files into these exact protected paths. Keep its decryption key and access grants usable without the lost workstation, cluster or endpoint. Before handover, have the successor retrieve the retained files without displaying secrets, use the scoped reader and encryption key to restore an older point from the secondary, and verify a new writer/reader round-trip on the accepted endpoint. Retain the tested access references, package identities, primary/secondary URLs, namespace/release/claim bindings, retention/hold decisions and named operating/alerting owners with the installation record. A copy that only its original author can decrypt is not custody.

## Resume an existing deployment

### Load retained context

In direnv-hooked Bash, enter the actual retained deployment directory. A replacement uses its nested `applications/<instance>/deployments/<deployment>` directory.

```bash
cd "${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation/clusters/cluster-1/applications/restic"
```

At the next prompt, the deployment context file has loaded the retained deployment and cluster access. It does not acquire a chart or render package declarations.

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

The worker opens retained repositories natively before serving again. Ordinary process/controller restart while running uses retained state without reinitializing it or consulting recovery sources.

### Established-serving withdrawal

Keep the controller available until it withdraws Service access, scales the endpoint down and confirms workload termination. After interruption it reconciles the retained stop intent.

Kubernetes can restart the configured rest-server container during API observation loss, with native authentication, private repositories and append-only enforcement intact. Admitted native workers also continue until Kubernetes terminates them or the command finishes. Stop can interrupt transfers after HTTP success headers; require native command success and verified complete data. Finish required publication and replication before stopping. If drainage cannot be confirmed, independently retire the source before activating a replacement.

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

### Change a transport password

Start with all retained repository inputs; do not change the encryption `password`. Coordinate the replacement with that repository's consumers. Select `REPOSITORY` and, for the shared store-backed path, `INPUT_KEY=restPassword` in [Prepare repository inputs](#prepare-repository-inputs). Then explicitly select a new unused entry and change only this binding's retained reference:

```bash
set +x
set -euo pipefail
PREVIOUS_ENTRY="$INPUT_ENTRY"
read -r -p 'New transport password pass entry (without .gpg): ' INPUT_ENTRY
export INPUT_ENTRY
test -n "$INPUT_ENTRY" && test "$INPUT_ENTRY" != "$PREVIOUS_ENTRY" || exit 1
case "$INPUT_ENTRY" in /*|*/|*.gpg|-*|~*) exit 1 ;; esac
case "/$INPUT_ENTRY/" in */../*|*/./*|*//*) exit 1 ;; esac
test ! -e "$PASSWORD_STORE_DIR/$INPUT_ENTRY.gpg" && test ! -L "$PASSWORD_STORE_DIR/$INPUT_ENTRY.gpg" || exit 1
yq -i '.protectedInputs[strenv(INPUT_ID)].credential.passEntry = strenv(INPUT_ENTRY)' "$VALUES"
```

Follow the shared binding validation and new-secret generation (or import an independently supplied replacement), keeping these selected variables. Keep the former encrypted entry unchanged. After silent decryption verification, remove only the old disposable working `restPassword`, then retrieve `INPUT="$INPUT_ID"` to its retained destination through shared retrieval. Retain the updated binding and encrypted entry before publishing it. Standalone operators supply and retain the replacement through their own custody path. Do not remove the former custody entry until withdrawal and retention permit it.

Run [Reconstruct endpoint authentication](#reconstruct-endpoint-authentication) for the complete declared set. This changes only the selected account's credential and preserves every other declared user's access. Then update the runtime copy:

```bash
AUTH=$(yq -er '.credentials.bindings[strenv(INSTANCE)].authentication.secretName' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$AUTH" \
  --from-file=htpasswd="$INSTALL_DIR/protected/htpasswd" --dry-run=client -o yaml |
  kubectl --context "$KUBE_CONTEXT" -n "$NS" apply -f -
```

Kubernetes projects the updated file; rest-server checks for changes natively, at most once per 30 seconds of requests after projection. This is not immediate revocation. Verify that the new credential succeeds and the former one is rejected before declaring withdrawal complete. For urgent revocation, stop the endpoint first and confirm drainage. There is no chart update, input-hash invalidation or repository reconstruction for password-file updates.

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

Starting condition: a healthy endpoint, [chart-backed operations prepared](#prepare-chart-backed-operations), retained credentials for every existing repository and an unused repository name. First [stop the endpoint](#stop-and-start) and confirm drainage. Preserve existing declarations and history. Supply `protected/ca.crt` if not already present.

```bash
export REPOSITORY=paperless
yq -i '.services[strenv(INSTANCE)].repositories += [{"name": strenv(REPOSITORY)}]' "$VALUES"
helm template "$RELEASE" "$CHART" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/restic-connections.yaml"
RESTIC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/restic-connections.yaml")
```

Follow [Prepare repository inputs](#prepare-repository-inputs) for this new name only, then [Reconstruct endpoint authentication](#reconstruct-endpoint-authentication) for all declared repositories. Create only the added repository's encryption Secret, update authentication and apply the changed repository list:

```bash
directory="$INSTALL_DIR/protected/repositories/$REPOSITORY"
KEY=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].passwordSecret' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$KEY" --from-file=password="$directory/password"
AUTH=$(yq -er '.credentials.bindings[strenv(INSTANCE)].authentication.secretName' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$AUTH" \
  --from-file=htpasswd="$INSTALL_DIR/protected/htpasswd" --dry-run=client -o yaml |
  kubectl --context "$KUBE_CONTEXT" -n "$NS" apply -f -
helm upgrade "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" --reset-values -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
```

Use the ordinary [start block](#stop-and-start); native admission initializes the added repository. Verify its backup/recovery round-trip before handing it to a consumer.

## Connect an application

Use one declared, admitted repository per logical application. The [Keycloak release records](https://github.com/bartlapp/bartl-keycloak/releases), [Paperless release records](https://github.com/bartlapp/bartl-paperless/releases) and [Forgejo release records](https://github.com/bartlapp/bartl-forgejo/releases) identify their installation, identity setup, capture and reconstruction procedures. Read each consumer's recorded package version and follow its matching version-bound README, not a default-branch procedure. Complete its deployment-directory creation first and leave that consumer terminal at its repository-credential checkpoint.

In a separate terminal, [resume the selected Restic deployment](#resume-an-existing-deployment) and [prepare chart-backed operations](#prepare-chart-backed-operations). Choose the declared repository once. Supply `CONSUMER_DIR` explicitly for a standalone/external consumer, or select `CONSUMER_DEPLOYMENT` to derive its directory from the retained placement. An explicit directory requires no consumer deployment record. Export only that repository's append-only credential set for capture and recovery:

```bash
export REPOSITORY="${REPOSITORY:-paperless}"
HANDOFF_DIR="${CONSUMER_DIR:-}"
if [ -z "$HANDOFF_DIR" ]; then
  export CONSUMER_DEPLOYMENT="${CONSUMER_DEPLOYMENT:-paperless}"
  CONSUMER_INSTANCE=$(yq -er '.deployments[strenv(CONSUMER_DEPLOYMENT)].instance' "$VALUES")
  CONSUMER_CLUSTER=$(yq -er '.deployments[strenv(CONSUMER_DEPLOYMENT)].cluster' "$VALUES")
  HANDOFF_DIR="$WORK_DIR/clusters/$CONSUMER_CLUSTER/applications/$CONSUMER_INSTANCE"
  if [ "$CONSUMER_DEPLOYMENT" != "$CONSUMER_INSTANCE" ]; then
    HANDOFF_DIR="$HANDOFF_DIR/deployments/$CONSUMER_DEPLOYMENT"
  fi
fi
test -d "$HANDOFF_DIR"
REPOSITORY_URL=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].repository' "$INSTALL_DIR/restic-connections.yaml")
printf '%s\n' "$REPOSITORY_URL"
mkdir "$HANDOFF_DIR/repository"
cp "$INSTALL_DIR/protected/repositories/$REPOSITORY/"{username,restPassword,password} "$HANDOFF_DIR/repository/"
cp "$INSTALL_DIR/protected/ca.crt" "$HANDOFF_DIR/repository/ca.crt"
```

Return to the consumer terminal and continue its credential/runtime-Secret procedure with these files. For direct backup, supply the declared URL as `backup.repository`; for composed backup, select this Restic deployment and repository at the consumer's composed branch instead. Never add a direct URL to an existing endpoint binding. Native admission owns repository initialization; do not run `restic init`. The consumer owns capture and reconstruction; this handoff creates neither an application backup nor a new repository and exports no other repository or destructive-maintenance credentials.

## Scheduled replication

Starting condition: both endpoints are usable, with independent storage, credentials and TLS. For a new secondary, its recovery declaration selects the primary and that repository's append-only credential; automatic initialization copies chunker parameters and history into its own independent key. Once established, intact secondary startup needs no primary access. Never initialize an existing secondary manually.

On the primary, first [prepare chart-backed operations](#prepare-chart-backed-operations), then choose an unused copy name, local repository, secondary host/repository and independently recovered destination input directory. It contains the secondary's repository-scoped append-only username, restPassword, password and ca.crt. Keep the same inputs independently available for secondary recovery.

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

Run the following on the selected recovery host with the native Restic client and its independently supplied reader files. The paths are on that host, not implicitly on the operator's laptop. Ordinary application reconstruction remains owned by its package.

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
  type == "object" and has("authSecret") and has("tlsSecret") and (has("tls") | not)' \
  "$TARGET_STAGE/bartl-restic/interface.schema.json" >/dev/null || {
  printf '%s\n' 'Stop: target stable lacks the native authentication and ingress TLS interface. Do not interrupt the source.' >&2
  exit 1
}
MATCHING_PACKAGE=$(yq -o=json '.packages // {}' "$VALUES" |
  jq -r --arg version "$TARGET_VERSION" '[to_entries[] |
    select(.value.chart == "oci://ghcr.io/bartlapp/bartl-restic" and .value.version == $version) | .key][0] // empty')
if [ -n "$MATCHING_PACKAGE" ]; then TARGET_PACKAGE="$MATCHING_PACKAGE"; fi
```

### Retire the reachable source

For a lost or already retired source, skip these source commands and use independent isolation controls. For a reachable source, verify required final copies first; stopping ends active copies.

```bash
export SOURCE_DEPLOYMENT="$DEPLOYMENT"
export SOURCE_DIR="$INSTALL_DIR"
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch resticapplication/backup-restic \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=30m
yq -i '.operations.deployments[strenv(DEPLOYMENT)].ingressEnabled = false' "$VALUES"
helm upgrade "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" --reset-values -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait ingress/backup-restic \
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
```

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
mkdir -p "$INSTALL_DIR/protected/repositories"
cp "$SOURCE_DIR/protected/ca.crt" "$INSTALL_DIR/protected/ca.crt"
if [ -d "$SOURCE_DIR/protected/credentials" ]; then
  cp -R "$SOURCE_DIR/protected/credentials" "$INSTALL_DIR/protected/credentials"
fi
while IFS= read -r REPOSITORY; do
  export REPOSITORY
  directory="$INSTALL_DIR/protected/repositories/$REPOSITORY"
  mkdir "$directory"
  source_directory="$SOURCE_DIR/protected/repositories/$REPOSITORY"
  cp "$source_directory/password" "$directory/password"
  cp "$source_directory/restPassword" "$directory/restPassword"
  KEY=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].passwordSecret' "$INSTALL_DIR/restic-connections.yaml")
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$KEY" --from-file=password="$directory/password"
  RECOVERY_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].recovery.secretName' "$INSTALL_DIR/restic-connections.yaml")
  RECOVERY_INPUTS="$INSTALL_DIR/protected/credentials/$RECOVERY_SECRET"
  mkdir -p "$RECOVERY_INPUTS"
  cp "$SECONDARY_INPUTS/$REPOSITORY/"{username,restPassword,password,ca.crt} "$RECOVERY_INPUTS/"
  kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$RECOVERY_SECRET" \
    --from-file="$RECOVERY_INPUTS/"
done < <(yq -r '.backup.providers[strenv(INSTANCE)].repositories | keys | .[]' "$INSTALL_DIR/restic-connections.yaml")
```

### Retarget retained input destinations

Replacement authorizes moving this instance's repository working inputs to the selected target deployment. After copying the retained bytes above, update only existing file destinations below; preserve their encrypted entries, owners and additional consumers. Standalone operation without protected-input bindings skips them. This makes later retrieval and transport rotation select the replacement rather than the retired source:

```bash
(
  set -euo pipefail
  case "$INSTALL_DIR" in "$WORK_DIR"/*) ;; *) exit 1 ;; esac
  while IFS= read -r name; do
    for key in password restPassword; do
      case "$key" in password) suffix=password ;; restPassword) suffix=rest-password ;; esac
      export INPUT_ID="$INSTANCE-$name-$suffix"
      if INPUT="$INPUT_ID" yq -e '.protectedInputs | has(strenv(INPUT))' "$VALUES" >/dev/null; then
        yq -o=json '.protectedInputs[strenv(INPUT_ID)]' "$VALUES" |
          jq -e --arg instance "$INSTANCE" '.owner == {kind:"service",id:$instance} and
            (.destination.file | type == "string")' >/dev/null
        export INPUT_DESTINATION="${INSTALL_DIR#"$WORK_DIR"/}/protected/repositories/$name/$key"
        yq -i '.protectedInputs[strenv(INPUT_ID)].destination.file = strenv(INPUT_DESTINATION)' "$VALUES"
      fi
    done
  done < <(yq -r '.services[strenv(INSTANCE)].repositories[].name' "$VALUES")
)
```

Run the shared [installation validator](https://github.com/bartlapp/bartl-app#validate-an-installation-record) before using the rebound inputs. Destination rebinding neither rotates nor regenerates credentials.

The target retains each original encryption key and repository-scoped transport credential; none is regenerated. Run [Reconstruct endpoint authentication](#reconstruct-endpoint-authentication), then create only the authentication Secret using the second block in [Create runtime credential copies](#create-runtime-credential-copies). Recovery Secrets use the selected surviving endpoint's credentials. Restore replication destination Secrets before enabling schedules.

Compare target PVC UID/backing PV against retained source identities: storage must be independent. Do not copy ownership annotations, failed-state markers or the source namespace's certificate Secret.

Prepare the target TLS Secret through [Prepare the endpoint certificate](#prepare-the-endpoint-certificate), using the target namespace, context, rendered Secret name and unchanged hostname. Retain the selected certificate owner and CA unless an authorized change selects otherwise; wait for its ready target certificate and Secret before installation.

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

For hosting.de, set `DNS_HOST="$RESTIC_HOST"` and `DNS_IPV4="$INGRESS_IPV4"`; supply `DNS_SOURCE_IPV4` from the independently retained source routing/infrastructure assignment, not a live DNS answer. Complete Base's [Change a service address](https://github.com/bartlapp/base-k3s/blob/main/README.md#change-a-service-address), including inspection and publication/client-route verification, then return here. Preserve the existing record ID/TTL. Other selected providers retain their native interface and these ownership boundaries.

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

The worker copies chunker parameters and history, checks all destination data and verifies snapshot correspondence. Inspect the result against the authorized secondary inventory, restore an older point and compare contents, then perform a new backup/recovery round-trip with the target's append-only credential. Confirm denial of destructive backup-content requests. A confirmed empty secondary permits initialization: Ready alone does not prove recovery of expected history.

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

Verify restored schedules and suspension settings, then remove the temporary file with `rm "$REPLICATION_BEFORE"` and resume consumer publication. Retain the file across shell/workstation changes until restoration succeeds. Source stop intent remains unchanged. If the target may have accepted new writes, establish authoritative history before any source return.

Failed work remains visible and stopped. Inspect the native logs; a lost acknowledgement or failed observation is not evidence of damaged repository data. After correcting the cause, explicit stop followed by start permits fresh native observation of retained state. A persisted reconstruction marker still refuses incomplete initialization/copy: preserve diagnostics and retry reconstruction on another empty target rather than clearing it. Native backend retries can run for 15 minutes per operation; client timeout does not cancel them.

## Supported uninstall

Starting condition: [retained context loaded](#load-retained-context), retained configuration/credentials/history, authorized removal and no concurrent intent writer. Chart acquisition is not required. First confirm [operator-owned maintenance has ended](#maintenance-completion-and-interruption). Read the retained claim identity from the installation record or live CR before deleting it. Stop consumer publication and finish required replication before draining the endpoint. Export required logs first. Delete the application while its controller is alive, then uninstall Helm:

**Permanent retirement only:** before deleting the installed resources, capture the route's actual hostname/TLS binding below. This works without a local `restic-connections.yaml` and does not render shared settings that may already describe a replacement. For retained-state reinstall, skip this capture and the permanent certificate/DNS cleanup; retain names, certificate and Secret.

```bash
REMOVAL_ROUTE=$(kubectl --context "$KUBE_CONTEXT" -n "$NS" get ingress/backup-restic -o json)
RESTIC_HOST=$(printf '%s' "$REMOVAL_ROUTE" | jq -er '[.spec.rules[].host] | unique |
  if length == 1 then .[0] | strings | select(length > 0) else error("Expected one installed route hostname") end')
TLS_SECRET=$(printf '%s' "$REMOVAL_ROUTE" | jq -er --arg host "$RESTIC_HOST" '[.spec.tls[] |
  select(.hosts == [$host]) | .secretName] | unique |
  if length == 1 then .[0] | strings | select(length > 0) else error("Expected one matching TLS binding") end')
export TLS_HOST="$RESTIC_HOST"
export DNS_HOST="$RESTIC_HOST"
export KUBE_CONTEXT NS TLS_SECRET
```

Keep these inputs through finalization and cleanup. If the route is absent (including disabled ingress) or source access is unavailable, stop this capture; use independently retained verified endpoint/TLS bindings and inspect exact provider assignments through Base's cleanup owners instead. Do not guess from shared values/current DNS, recreate a route or restart a retired source. Missing identity/ownership blocks cleanup; unavailable source access does not authorize the live uninstall below.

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

Finalization releases only this application's claim binding after confirmed drainage. Ordinary stop retains ownership. PVC, data, Secrets and shared CRD survive supported uninstall; an incomplete reconstruction marker remains on disk and still blocks startup. A timeout requires inspection, not finalizer removal.

For permanent retirement, use the installed-placement inputs captured before uninstall above, or independently retained verified bindings for an already absent source. Missing inputs block namespace/cluster disposal; do not reconstruct them from replacement settings. Skip this cleanup for retained-state reinstall.

Follow Base's [application certificate removal](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#remove-application-certificate), keeping issuer/controller/webhook/keys available through challenge cleanup. Then follow [Remove unused service DNS assignments](https://github.com/bartlapp/base-k3s/blob/main/README.md#remove-unused-service-dns-assignments) for `RESTIC_HOST`. Retain certificates and names used by a replacement or retained-state reinstall; remove only inspected exclusively owned DNS values and verify provider plus authoritative/public absence. Namespace/data destruction still needs its separate disposition decision.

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

Starting conditions: the selected cluster-administrator context, authorized retention/deletion, the repository's existing encryption key and enough RAM, temporary disk and repository repack headroom. Cluster RBAC and storage access protect this path; application credentials grant neither. Stop conflicting publication, finish required replication, then [stop the endpoint](#stop-and-start) and confirm drainage. Keep `spec.running=false` throughout maintenance.

On the workstation, select the repository and derive its storage binding from the retained declaration:

```bash
export REPOSITORY=records
CLAIM=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].maintenance.claimName' "$INSTALL_DIR/restic-connections.yaml")
REPOSITORY_PATH=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].maintenance.path' "$INSTALL_DIR/restic-connections.yaml")
KEY=$(yq -er '.backup.providers[strenv(INSTANCE)].repositories[strenv(REPOSITORY)].passwordSecret' "$INSTALL_DIR/restic-connections.yaml")
MAINTENANCE_POD=restic-maintenance
RESTIC_IMAGE=docker.io/restic/restic:0.19.1@sha256:08916bcda4a4435f9d9828ebb4e91bb7ada3d2c8a53699788930e0ae1bd4fa67
kubectl --context "$KUBE_CONTEXT" -n "$NS" run "$MAINTENANCE_POD" \
  --image="$RESTIC_IMAGE" --restart=Never --rm -it \
  --overrides="$(jq -nc --arg claim "$CLAIM" --arg key "$KEY" '{
    spec:{automountServiceAccountToken:false,
      containers:[{name:"restic-maintenance",volumeMounts:[
        {name:"data",mountPath:"/data"},{name:"key",mountPath:"/key",readOnly:true}]}],
      volumes:[{name:"data",persistentVolumeClaim:{claimName:$claim}},
        {name:"key",secret:{secretName:$key}}]}}')" --override-type=strategic \
  --env="RESTIC_REPOSITORY=$REPOSITORY_PATH" --env=RESTIC_PASSWORD_FILE=/key/password \
  --command -- /bin/sh
```

The new prompt is inside an attached, ad hoc maintenance shell on the repository storage. It exposes no network service and has no restart or retry owner. Only the selected key is mounted; the claim contains the endpoint's repositories, so this is administrator authority, not a consumer interface. Do not mount the claim into an application. While this Pod uses the claim, the controller reports drainage pending; it does not cancel administrator-owned work. Remove the Pod before restarting or removing the endpoint.

### Check repository integrity

Inside that shell, keep each command in the foreground and inspect its exit status:

```sh
restic check --read-data
restic snapshots
```

Require a successful full-data check. A small fixture does not establish production sizing; see [upstream memory and temporary-space guidance](https://github.com/restic/restic/blob/v0.19.1/doc/047_tuning_parameters.rst).

### Delete an authorized recovery point

Select an authorized full snapshot ID from the native inventory. Primary and secondary retention are independent; source history may be copied again while it remains at the other endpoint.

```sh
FULL_SNAPSHOT_ID=REPLACE_WITH_SELECTED_64_CHARACTER_ID
restic cat snapshot "$FULL_SNAPSHOT_ID"
restic forget --prune "$FULL_SNAPSHOT_ID"
restic list snapshots
restic check
```

Require native command success, the selected ID absent, intended retained points present and a successful integrity check. Do not continue through a failed command.

Append-only is not immutable storage: it does not protect against host compromise, capacity exhaustion or malicious additions. A compromised client can add forged snapshots and timestamps and cause a count-based or newest-per-period retention policy to discard legitimate points.

For policy-based deletion, [upstream recommends `forget --keep-within`](https://restic.readthedocs.io/en/stable/060_forget.html#security-considerations-in-append-only-mode), with a correct administrator system clock, so all snapshots within the chosen duration survive rather than only an attacker's newer points. The protection ends outside that duration: running `--keep-within 7d` eight days after the last good point can still remove all legitimate history. Select the retention window and inspect unexpected additions or timestamps before deletion; use `--dry-run` to review policy effects. This package neither chooses retention nor schedules destructive maintenance.

### Maintenance completion and interruption

After commands finish, run `exit` to leave the Pod shell. Back on the workstation, require the attached Pod to be gone:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "pod/$MAINTENANCE_POD" --for=delete --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=5m
```

Only then explicitly [start the endpoint](#stop-and-start) and resume paused publication. No maintenance work is queued for restart.

If the terminal or API connection is lost, do not infer completion. Inspect this exact Pod, reattach with `kubectl attach -it "$MAINTENANCE_POD" --context "$KUBE_CONTEXT" -n "$NS"`, or deliberately end it using ordinary `kubectl delete pod` and confirm termination; never force-delete to claim drainage. An unreachable worker leaves execution unresolved. Keep the endpoint stopped until resolved.

Native locks remain enabled. Only after establishing that a lock holder ended may the administrator use `restic unlock`. An interrupted `forget --prune` may already have deleted the snapshot without finishing prune. In a new attached maintenance shell, inspect `restic list snapshots`: if the authorized ID is absent, finish that cleanup with `restic prune`, then `restic check`. Repeating `forget --prune` for an absent ID does not run prune. An interrupted native prune does not roll back a completed snapshot deletion; never invoke unsafe no-space recovery automatically.

## Why the remaining coordination exists

Rest-server supplies HTTP authentication, private repository namespaces, append-only enforcement, credential-file reload and process termination. Traefik supplies TLS and certificate adoption. Native Restic supplies encryption, locks, copying, integrity checks and maintenance. None needs a Bartl proxy, serving wrapper, certificate watcher or maintenance controller.

The package still coordinates absent-state reconstruction before exposing a repository, finite scheduled copies and whole-application stop. A single PVC binding and native filesystem lock exclude conflicting lifecycle owners; ReadWriteOnce alone does not exclude same-node writers. An on-disk transition marker prevents serving an incomplete multi-command reconstruction, which native `init` plus `copy` cannot commit atomically. Input identity binds only repository inputs and encryption keys, not TLS or transport authentication. Finite-worker admission prevents a delayed Job from starting after stop; Kubernetes owns termination after that admission. Current-generation status and confirmed workload drainage distinguish a stop request from actual completion. An explicit restart can reobserve intact state after failed control bookkeeping without erasing a reconstruction marker.

Retained startup opens the repository with native `restic cat config`; it does not rescan all history or run an integrity-check ceremony. Full checking remains deliberate maintenance. Initialization/reconstruction checks its newly produced data and snapshot correspondence before serving. Observation distinguishes absent state from partial state without maintaining a parallel repository schema.

## Helm inputs and connections

[interface.schema.json](chart/interface.schema.json) defines static fields; [defaults.yaml](chart/defaults.yaml) supplies static defaults. Selecting `deployment` reads `deployments.<deployment>` and `packages.<package>`, checks the Helm target and chart version, then applies only `operations.deployments.<deployment>.ingressEnabled` over the selected service. Omission restores static defaults/derivation, maps merge by key, lists replace, and explicit false remains effective. Unknown selected-service fields fail; unrelated services/resources remain untouched. `running` and `replicas` are rejected in selected service values and deployment operation overrides. Restic supports one endpoint, not replica/database topology: only CR `spec.running` controls its runtime, defaulting true on new creation. Helm omits that field. Restic needs no resolved input. Without a deployment record, `instance` selects the service directly and its `release` can assert the chart version.

| Input under services.<instance>      | Default or purpose                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------- |
| hostname                             | restic.<dns.root>; explicit override wins                                              |
| release                              | Optional assertion matching the selected chart version                                 |
| existingClaim, tlsSecret, authSecret | repository, repository-tls, repository-auth; operator-owned                            |
| ingress.enabled, ingress.entryPoint  | true, websecure; false withdraws the supported client route, not native authentication |
| repositories                         | []; each name derives a native username and <name>-repository-key                      |
| repositories[].recovery              | Surviving host, repository and append-only credentialsSecret                           |
| replication                          | Independent destinations, schedules, suspension and deadlines                          |

Render declarations offline with the verified chart:

```bash
helm template "$RELEASE" "$CHART" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/restic-connections.yaml"
RESTIC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/restic-connections.yaml")
TLS_SECRET=$(yq -er '.credentials.bindings[strenv(INSTANCE)].tls.secretName' "$INSTALL_DIR/restic-connections.yaml")
CLAIM=$(yq -er '.storage.claims[strenv(INSTANCE)].repository.claimName' "$INSTALL_DIR/restic-connections.yaml")
```

Declarations expose the HTTPS hostname, repository URL, native username, shared authentication Secret, separate encryption-key Secret and maintenance claim/path. Recovery and replication credentials use username/restPassword/password/ca.crt. No declaration creates credentials, history or application captures. TLS remains an ingress input, absent from the application CR and controller's Secret permissions. Related interface work: [bartl-app#7](https://github.com/bartlapp/bartl-app/issues/7).

## Qualification and maintenance

The [release records](https://github.com/bartlapp/bartl-restic/releases) own exact artifact/procedure identities, exercised behavior, evidence reuse and consequential limits. Use the record matching the selected package; historical evidence does not qualify changed paths.

### Qualification and test output

Use `go test ./...` and `node tests/chart.mjs` offline. Native Restic 0.19.1 on PATH enables `TestIdleLifecycleAddsFirstNativeRepository`; otherwise that integration case skips. Run native integration only in the authorized lab.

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

Live checks run on an explicitly authorized disposable Hetzner Linux host, not the workstation. Follow this README first to install the exact candidate with synthetic `alpha` and `beta` repositories, distinct keys, a real ingress hostname and independently issued TLS. Use Let's Encrypt staging with test-client-only trust. Provisioning, DNS, budget and final infrastructure disposal remain with the lab owner.

Run on the disposable K3s node with root access to its CRI socket, Node.js, kubectl, Helm, yq, OpenSSL and cmctl. The restart exercise uses the bundled `crictl` to stop the exact observed rest-server container; signalling PID 1 from inside its own namespace does not establish a process failure. Supply the already selected installation inputs:

```bash
export BARTL_RESTIC_LAB=hetzner BARTL_RESTIC_DISPOSABLE=yes
export KUBECONFIG=/absolute/path/to/this-labs-kubeconfig
export BARTL_RESTIC_CONTEXT="$KUBE_CONTEXT"
export BARTL_RESTIC_CLUSTER_UID
BARTL_RESTIC_CLUSTER_UID=$(kubectl --context "$KUBE_CONTEXT" get namespace kube-system -o jsonpath='{.metadata.uid}')
export BARTL_RESTIC_NAMESPACE="$NS" BARTL_RESTIC_RELEASE="$RELEASE"
export BARTL_RESTIC_APPLICATION=backup-restic
export BARTL_RESTIC_HOST="$RESTIC_HOST" BARTL_RESTIC_TLS_SECRET="$TLS_SECRET"
export BARTL_RESTIC_INPUTS="$INSTALL_DIR/protected/repositories"
export CLIENT_CA_BUNDLE="$INSTALL_DIR/protected/ca.crt"
# BARTL_RESTIC_CHART remains the exact retained candidate archive.
node --test tests/native-lab.mjs
```

The runner checks native authentication, isolation, append-only contents, locks, backup/recovery, backend access, actual certificate adoption during transfer, intentional stop, native termination, process restart during denied API observation, protected filesystem maintenance and retained-state reinstall. It uses only named probe resources and stdout, with no qualification ledger. Certificate renewal requires a cert-manager Certificate named like the TLS Secret; independently supplied TLS is also supported by the product, but use automated issuance for this renewal exercise. The installed image must match the candidate; substituting an old image does not qualify changed executable code.

To repeat only the affected phase after a fixture correction, use Node's native selection, for example `node --test --test-name-pattern='observation and native maintenance' tests/native-lab.mjs`. Each invocation creates a distinct synthetic recovery point; it does not select an earlier run's fixture by a shared tag. Start with the endpoint Ready, and retain prior passing results only for unchanged product bytes and behavior.

The endpoint is left stopped. For replication, explicitly start it, prepare a separate secondary through the ordinary recovery/replication recipes, and leave the selected copy schedule suspended while testing. Supply `BARTL_RESTIC_SECONDARY_NAMESPACE`, `BARTL_RESTIC_SECONDARY_APPLICATION`, `BARTL_RESTIC_SECONDARY_HOST` and `BARTL_RESTIC_SECONDARY_INPUTS` for that installation and `BARTL_RESTIC_COPY` from the primary declaration:

```bash
node tests/replication.mjs
```

This checks native copying with independent encryption keys, idempotence, truthful authentication failure and byte-correct secondary recovery with primary stopped. It does not claim host/provider independence from a single-node lab. Controller/native unit regressions retain ownership, stale-worker, incomplete-transition and observation-loss cases without re-running historical lifecycle matrices. The former proxy-specific runners are superseded by these ingress-based checks.

Probe resources are removed, but endpoint installations and their synthetic histories remain for the README's finalization and authorized data disposal. On any failure, inspect native results and live resources before continuing. Finish the owning package's removal procedure, remove run-owned DNS and infrastructure, and remove temporary credentials/tools. Preserve only explicitly selected candidate artifacts and source versions.

## Release maintenance

Publish immutable public OCI packages under `ghcr.io/bartlapp`, independently of private source access. Never overwrite released versions or silently change visibility/team access.

1. Inspect live repository policy/access and package authority before authorized remote writes. Publication needs `write:packages`; new public package visibility requires explicit approval and an administrator.
2. Commit release changes separately. When executable code changes, build on an authorized Hetzner host with `Dockerfile`, `--platform linux/amd64`, `--provenance=false`, `--build-arg VERSION=VERSION` and `--build-arg REVISION=FULL_SOURCE_SHA`. Retain source and OCI archives outside Git.
3. Set chart version and pin the retained image manifest digest. Stage `chart/` with root LICENSE/NOTICE, then package once. Retain the chart archive and checksum.
4. Publish those retained bytes with digest preservation and isolated temporary credentials. Do not rebuild/repackage between qualification and publication.
5. With empty registry credentials, acquire chart/image and verify identities. For changed runtime or deployment behavior, smoke-install on an authorized disposable Hetzner cluster: check current-generation admission, authenticated backup/restore, stop/start and actual runtime image IDs. A stable promotion may reuse a live-qualified candidate's results when runtime image digests are unchanged and archive-content/render comparisons prove that only release metadata differs. Identify the qualified candidate and reused scope explicitly; do not claim a new live run of the stable wrapper.
6. Record artifacts, concise evidence, limits and cleanup/budget outcome in the release/integration record. Use the permitted integration workflow, preserve independently referenced evidence versions, retain raw output externally and remove disposable infrastructure.

Original code/configuration use [Apache-2.0](LICENSE); documentation uses CC-BY-4.0 as stated in [NOTICE](NOTICE). Upstream components retain their own terms.

## Sources

- [Restic: copying repositories](https://restic.readthedocs.io/en/stable/045_working_with_repos.html#copying-snapshots-between-repositories).
- [rest-server 0.14.0](https://github.com/restic/rest-server/blob/v0.14.0/README.md).
- [Restic 0.19.1 copy/locks](https://github.com/restic/restic/blob/v0.19.1/cmd/restic/cmd_copy.go), [retry defaults](https://github.com/restic/restic/blob/v0.19.1/internal/global/global.go) and [strict object inventory](https://github.com/restic/restic/blob/v0.19.1/cmd/restic/cmd_list.go).
