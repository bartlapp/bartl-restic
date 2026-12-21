# Bartlized Restic backend

Run a single Restic HTTPS endpoint. Consumers use one repository-scoped append-only account for both backup and recovery. Each consumer owns consistent capture and application recovery; the endpoint serves repositories, copies history and can reconstruct itself from independent storage. The storage operator owns retention, destructive maintenance and recovery readiness.

Work in direnv-hooked Bash on the workstation unless a step names another host. Keep tracing off and stop on a failed command. Do not replay creation on a partially prepared target.

| To…                                            | Start here                                                                                                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy a new endpoint                          | [Prerequisites and release](#prerequisites-and-release), then follow the installation through HTTPS acceptance.                                                                                                                       |
| Operate an existing endpoint                   | [Resume it](#resume-an-existing-deployment), then [stop or start it](#stop-and-start), [apply static configuration](#apply-static-configuration-and-restart-the-controller) or [maintain endpoint access](#maintain-endpoint-access). |
| Give an application backup and recovery access | [Add a repository](#add-a-repository), then [connect the application](#connect-an-application).                                                                                                                                       |
| Protect or recover history                     | [Retain operating inputs](#retain-operating-and-recovery-inputs), [replicate](#scheduled-replication), [restore files](#recover-from-the-secondary) or [replace the endpoint](#replace-an-endpoint-on-fresh-storage).                 |
| Check or remove data or an endpoint            | [Native maintenance](#native-maintenance) for data; [supported uninstall and reinstall](#supported-uninstall) for the endpoint.                                                                                                       |

## Prerequisites and release

Prepare the [operator tools](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#check-the-workstation) and Apache `htpasswd`. For acceptance and recovery, use an operator-controlled client with HTTPS access, the [native Restic client](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#verification-and-recovery-clients), jq and the repository's credentials, independent encryption key and CA bundle.

Use an amd64 Kubernetes cluster with registry egress, enforced NetworkPolicy and ReadWriteOnce storage that supports POSIX permissions, locking, atomic rename and fsync. Allow space for repository growth, copies and reconstruction. The [Base profile](https://github.com/bartlapp/base-k3s/blob/main/README.md) provides Traefik in `kube-system`, labelled `app.kubernetes.io/name=traefik`, with the `websecure` entrypoint. An equivalent cluster must provide the same ingress profile and isolation. Traefik terminates TLS; NetworkPolicy admits backend HTTP on port 8000 only from those ingress Pods. Cluster and node administrators remain trusted.

Start with a version-1 installation record and complete resource references. For an external cluster, [prepare supplied cluster access](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#use-supplied-cluster-access) with its administrator's kubeconfig; no Hetzner machine fields are needed.

This recipe requires `ResticApplication` `v1alpha2` with CR-owned `spec.running`, endpoint-level `authSecret` and ingress-owned TLS. It uses immutable images for rest-server 0.14.0 and Restic 0.19.1.

Enter the selected cluster:

```bash
cd "${WORK_DIR:?Select the installation first}/clusters/${CLUSTER_ID:?Select the cluster first}"
```

At the next prompt, direnv has loaded cluster access. Resolve the latest stable chart once and check its interfaces:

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

Keep the chart, version and matching procedure with the installation. Resume with that selection; do not resolve latest again for ordinary operation.

## Configure a new endpoint

Choose unused deployment and instance keys and a fresh namespace. Reuse a package key only if chart and version match. Use the Helm release name `backup`. To move an existing instance, [replace the endpoint](#replace-an-endpoint-on-fresh-storage) instead.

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

For an idle endpoint, set `repositories: []` in the new service entry. The authentication step below produces an empty password file, which denies all authentication. Apply any optional [Helm overrides](#helm-inputs-and-connections) before rendering.

At the next prompt, direnv has loaded the deployment and its `CHART` path. Render the connection declarations and create the namespace:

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

A WaitForFirstConsumer claim may stay Pending until scheduling. The operator owns the claim and Secrets. Never attach another active installation's claim.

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

Inspect ownership before changing DNS. Create the authorized A record and resolve conflicting AAAA records. For hosting.de, set `DNS_HOST="$RESTIC_HOST"` and `DNS_IPV4="$INGRESS_IPV4"` and follow Base's [initial service-DNS procedure](https://github.com/bartlapp/base-k3s/blob/main/README.md#prepare-service-dns), with the authorized zone and separate operator credential. For another provider, use its native record interface. Require authoritative and public answers reaching this ingress before HTTPS acceptance.

### Prepare the endpoint certificate

In the workstation shell with the new namespace selected, export the inputs for the certificate:

```bash
export TLS_HOST="$RESTIC_HOST"
export KUBE_CONTEXT NS TLS_SECRET
```

For automated issuance, follow Base's [DNS-01 cluster preparation](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-dns-01-issuance), then [prepare an application certificate](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#prepare-an-application-certificate) with these inputs. Continue when the Certificate is Ready and the declared TLS Secret exists. Issuance needs neither application ingress nor public HTTP-01 access.

Alternatively, supply a certificate and key for `TLS_HOST` and create the declared Secret without cert-manager:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret tls "$TLS_SECRET" \
  --cert="$INSTALL_DIR/tls/fullchain.pem" --key="$INSTALL_DIR/tls/key.pem"
```

In either case, supply the validating CA bundle at `$INSTALL_DIR/protected/ca.crt`.

### Prepare repository inputs

Prepare two independent values per repository: the encryption `password` and the transport `restPassword`. Recover the original encryption key for existing history. The `username` comes from the declaration and is not secret. This step makes no Kubernetes writes.

If you use the installation's sibling `pass` store, select each repository as `REPOSITORY` and run the block twice, first with `INPUT_KEY=password`, then with `INPUT_KEY=restPassword`. Bind both inputs before generating either:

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

For each selection, [retain the binding](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#retain-a-protected-input). Skip the shared interactive selection block and keep the variables above for validation. Choose an explicit store entry only if there is no binding. Once all required bindings exist, reselect each new input and follow the shared generation or import procedure. Never regenerate or overwrite an existing entry.

Build the complete input list before [retrieving protected inputs](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#retrieve-protected-inputs):

```bash
REQUIRED_INPUTS=()
while IFS= read -r name; do
  REQUIRED_INPUTS+=("$INSTANCE-$name-password" "$INSTANCE-$name-rest-password")
done < <(yq -r '.services[strenv(INSTANCE)].repositories[].name' "$VALUES")
```

Keep `REQUIRED_INPUTS` and select each name as `INPUT` for the shared source/destination and decryption blocks. Retrieval silently verifies matching files and decrypts only missing ones. Skip retrieval if the list is empty.

Without `pass`, supply the same files at `protected/repositories/<name>/{password,restPassword}` under `INSTALL_DIR` from independent custody. Only for a genuinely new repository, generate both files as follows:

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

Verify [independent custody](#retain-operating-and-recovery-inputs) before using the files.

### Reconstruct endpoint authentication

Build the bcrypt `htpasswd` file from the complete repository list, not from separately maintained accounts. The block derives each `username`, refuses missing credentials and replaces the password file only after completion. An empty list produces a file that denies all authentication.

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

After verifying custody, create the encryption Secrets:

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

Create the shared transport authentication Secret, even for an idle endpoint:

```bash
AUTH=$(yq -er '.credentials.bindings[strenv(INSTANCE)].authentication.secretName' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$AUTH" \
  --from-file=htpasswd="$INSTALL_DIR/protected/htpasswd"
```

### Seed a new secondary from the primary

Skip this step for a normal primary. For a new secondary, use a distinct instance, hostname, namespace and claim, and its own encryption key. Before first install, supply the primary repository's `username`, `restPassword`, `password` and `ca.crt` from custody. Use its append-only account, not storage administration access:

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

With no local repository, the worker copies the source's chunker parameters and history and checks the destination before serving. Failed source lookup blocks startup; only confirmed empty history permits empty initialization. Intact local repositories do not consult the source.

## Install and verify

Let the package initialize or reconstruct the repositories. Do not run `restic init` yourself.

### Create application intent

Select `INITIAL_RUNNING=false` to install stopped. Create a new application once, including for replacement or retained-state reinstall; never copy the source CR. If the cluster-wide CRD cannot support the target and all remaining controllers, use a new cluster.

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

Inspect installed CRD semantics, not just its version name. Lookup errors stop creation; an occupied target is not an update request. Do not substitute `kubectl apply`. The ownership annotations let Helm manage static fields without taking over `spec.running`.

### Install static configuration

Install static configuration without resetting intent:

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

Helm waits for the controller, not the endpoint. Require the condition and acknowledgement for the current CR generation. If installed stopped, require no executing endpoint, lifecycle or copy Pods. If running, check trusted HTTPS: use the client round-trip below for a populated endpoint; for an idle endpoint, run this from a client that trusts the endpoint certificate and require HTTP 401:

```bash
curl --silent --show-error -o /dev/null -w '%{http_code}\n' "https://$RESTIC_HOST/"
```

### Verify repository access from a client

Verify backup, restore and byte equality over public HTTPS, not through the volume. This checks the repository, not application-consistent capture. The [integration test](https://github.com/bartlapp/bartl-app/blob/main/tests/integration/verification.md#verify-a-repository) uses the prepared workstation as the client.

Put this repository's `username`, `restPassword`, `password` and `ca.crt` in a protected directory on the selected client. Use the declared URL and the absolute client path; keep these variables if the calling procedure already set them:

```bash
export REPOSITORY_URL=rest:https://restic.acme.fke.systems/keycloak/
export REPOSITORY_INPUTS="$HOME/bartl-verification/keycloak"
```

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

Keep the test point until retention authorizes deletion. [Connect consumers](#connect-an-application) with the tested repository access. Return to the workstation's deployment shell for package operations.

If uploads time out, inspect actual request size, bandwidth and concurrent transfers before changing native pack/connection settings or ingress policy. Traefik's default 60-second read timeout applies to each request, not the whole backup; even a progressing upload can exceed it. Restic targets 16 MiB packs, not a hard maximum. Keep TLS verification enabled. See [Restic tuning](https://restic.readthedocs.io/en/stable/047_tuning_parameters.html) and [Traefik entrypoint timeouts](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/).

### Retain operating and recovery inputs

Agree permitted data loss and interruption, source retirement, primary and secondary retention, holds, capacity and owners for alerts, integrity checks and restore exercises before relying on backups.

Keep `installation.yaml`, the deployment `.envrc`, immutable chart and images, cluster access, DNS authorization and secondary history independently available outside the primary failure and administrative domain. Keep the source PVC UID and backing PV identity available for the replacement storage check. Kubernetes Secrets are runtime copies; keep these inputs independently available too:

| Path under `INSTALL_DIR`                                                     | Contents                                                                                                                                                          |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protected/repositories/<name>/password`                                     | Encryption key for this repository on the instance.                                                                                                               |
| `protected/repositories/<name>/restPassword`                                 | Append-only transport password. The `username` and `protected/htpasswd` are derived.                                                                              |
| `protected/ca.crt`                                                           | CA bundle for native clients and credential Secrets.                                                                                                              |
| `tls/{fullchain.pem,key.pem}`                                                | Certificate and key, when supplied instead of target-side issuance.                                                                                               |
| `protected/credentials/<secretName>/{username,restPassword,password,ca.crt}` | Supplied recovery or replication inputs, under the declared `credentialsSecret` name. Retrieve all four; do not derive one endpoint's credentials from another's. |

Use the authorized encrypted store or offline encrypted medium; `pass` is optional. Document retrieval into these paths and ensure the successor can decrypt without the original workstation, cluster or endpoint. Keep chart caches, rendered declarations, logs and plaintext out of Git.

Before handover, have the successor retrieve inputs without displaying secrets, [restore an older secondary point](#recover-from-the-secondary) and [verify a new backup and restore](#verify-repository-access-from-a-client) on the accepted endpoint. Retain the tested access references, package identities, URLs, namespace/release/claim bindings, retention and hold decisions and named owners with the installation record.

## Resume an existing deployment

### Load retained context

Enter the retained deployment directory. For a replacement, use `applications/<instance>/deployments/<deployment>` under the selected cluster.

```bash
cd "${WORK_DIR_ROOT:-$HOME/bartl}/acme/acme-installation/clusters/cluster-1/applications/restic"
```

At the next prompt, direnv has loaded the deployment and cluster access:

```bash
set -euo pipefail
umask 077
```

### Inspect an installed endpoint

Inspect the live application without acquiring a chart:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o yaml
```

Unexpected absence is an error, not permission to create an application. If you deliberately uninstalled it and kept its data, use [Reinstall retained state](#reinstall-retained-state) instead.

### Prepare chart-backed operations

After [loading retained context](#load-retained-context), run this for the selected deployment before using Helm or reading connection declarations. It reacquires the recorded package only when missing, then renders declarations offline. Retrieve protected files only as needed for the chosen operation.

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

## Stop and start

[Load retained context](#load-retained-context); no chart or configuration change is needed. Exclude other intent writers. Finish required publications and copies, and export needed logs before stop can remove their Jobs and Pods. An interrupted transfer can already have received HTTP success headers; require native command success and verified complete data.

Confirm that [operator-owned maintenance](#maintenance-completion-and-interruption) has ended. Stopping the endpoint does not cancel external work.

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch resticapplication/backup-restic \
  --type=merge -p '{"spec":{"running":false}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Stopped" and .status == "True" and .observedGeneration == $g)'
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pods,jobs,cronjobs
```

Require no active endpoint, lifecycle or copy Pods. Stop withdraws Service access, scales down serving and suspends copy admission. Keep the controller available to end native workloads and confirm drainage. Incomplete work remains failed; an unambiguously matched native success may be retained, but cannot reopen writers while stopped.

Start the same deployment again:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" patch resticapplication/backup-restic \
  --type=merge -p '{"spec":{"running":true}}'
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
```

The worker opens retained repositories natively before serving. Ordinary restarts while running use retained state without reinitializing or consulting a recovery source.

### Established-serving withdrawal

A stop request or unreachable API is not proof of drainage. During API observation loss, an admitted endpoint can continue serving indefinitely, including a native container restart with authentication, isolation and append-only enforcement intact. Admitted workers also continue until they finish or Kubernetes terminates them. When observation returns, the controller reconciles the retained stop intent. If drainage cannot be confirmed, independently isolate the source before activating a replacement.

## Apply static configuration and restart the controller

### Reapply the selected package while stopped

[Stop the endpoint](#stop-and-start) and confirm drainage, then [prepare chart-backed operations](#prepare-chart-backed-operations). Edit only the intended static settings, or leave them unchanged to reapply the recorded package. This is not a release upgrade. Do not recreate the CR: Helm patches changes and removals against its previous manifest, leaves live `spec.running` untouched and does not undo direct CR edits when values are unchanged. Restore such edits explicitly.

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

Require no active endpoint, lifecycle or copy Pods. Start only by changing intent explicitly.

### Restart only the controller

[Load retained context](#load-retained-context); no chart is needed. Exclude other intent writers and check that restart preserves the selected run state:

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

If stopped, require no active endpoint, lifecycle or copy Pods. To resume, [start explicitly](#stop-and-start) and repeat [client verification](#verify-repository-access-from-a-client).

## Add a repository

Start with a healthy endpoint, [current connection declarations](#prepare-chart-backed-operations), retained inputs for existing repositories and an unused name. Supply `protected/ca.crt` if missing. [Stop the endpoint](#stop-and-start) and confirm drainage before changing the list:

```bash
export REPOSITORY=paperless
yq -i '.services[strenv(INSTANCE)].repositories += [{"name": strenv(REPOSITORY)}]' "$VALUES"
helm template "$RELEASE" "$CHART" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --set-string renderMode=connections \
  --show-only templates/connections.yaml > "$INSTALL_DIR/restic-connections.yaml"
RESTIC_HOST=$(yq -er '.services[strenv(INSTANCE)].endpoints.https.hostname' "$INSTALL_DIR/restic-connections.yaml")
```

[Prepare credentials](#prepare-repository-inputs) for the new name only, then [rebuild authentication](#reconstruct-endpoint-authentication) for the complete list. Create only the new encryption Secret, update authentication and apply the list:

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

[Start the endpoint](#stop-and-start) to initialize the new repository. [Verify it from a client](#verify-repository-access-from-a-client) before handing it to a consumer.

## Connect an application

Use one admitted repository per logical application. Follow the consumer README matching its recorded release ([Keycloak](https://github.com/bartlapp/bartl-keycloak/releases), [Paperless](https://github.com/bartlapp/bartl-paperless/releases), [Forgejo](https://github.com/bartlapp/bartl-forgejo/releases)). Leave that terminal at the repository-credential checkpoint, with the consumer directory already created.

In another terminal, [resume Restic](#resume-an-existing-deployment) and [render its current connections](#prepare-chart-backed-operations). Select `REPOSITORY` and either `CONSUMER_DEPLOYMENT` (derive the retained placement) or the actual `CONSUMER_DIR` (no consumer record required). The block prints the URL and copies only that repository's credentials, encryption key and CA:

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

Return to the consumer terminal and continue its credential and Secret setup. For direct backup, set `backup.repository` to the printed URL. For composed backup, select the Restic deployment and repository instead; never add a direct URL to an existing endpoint binding. Follow the consumer's procedure to capture and verify a recovery point.

Rest-server enforces authentication, private repositories and append-only access with `--private-repos --append-only`, not a proxy authorization rule. The account can read, add backups and manage native locks, including in its own subrepositories, but cannot overwrite or delete backup contents or access another user's repository. There is no separate restore-reader role or HTTP administrator. Transport credentials alone cannot decrypt history. Native locks coordinate cooperative clients; do not disable locking or blindly unlock. Consumers get no maintenance access.

## Maintain endpoint access

### Certificate renewal

The external certificate owner renews it. Traefik adopts the updated TLS Secret without restarting rest-server, changing repository access or disturbing intentional stop. Verify the served leaf certificate with Base's [renewal check](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#check-renewal-and-endpoint-adoption), with normal hostname and chain verification. Require successful transfers already in progress; Certificate Ready alone does not establish adoption.

### Change a transport password

Prepare the [connection declarations](#prepare-chart-backed-operations) and all retained repository inputs. Coordinate with affected consumers. Keep the encryption `password` unchanged. With `pass`, use the selection block in [Prepare repository inputs](#prepare-repository-inputs) for this `REPOSITORY` with `INPUT_KEY=restPassword`. Change only this binding to a new unused entry:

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

Keep those variables for shared binding validation, then generate or import the replacement. After silent decryption verification, remove only the old working `restPassword` and use shared retrieval with `INPUT="$INPUT_ID"`. Without `pass`, supply the replacement from your authorized custody. Retain the new input and binding before deploying it; keep the former custody entry until withdrawal and retention permit deletion.

[Rebuild the password file](#reconstruct-endpoint-authentication) for the full list so other accounts retain access. Update the runtime copy without Helm:

```bash
AUTH=$(yq -er '.credentials.bindings[strenv(INSTANCE)].authentication.secretName' "$INSTALL_DIR/restic-connections.yaml")
kubectl --context "$KUBE_CONTEXT" -n "$NS" create secret generic "$AUTH" \
  --from-file=htpasswd="$INSTALL_DIR/protected/htpasswd" --dry-run=client -o yaml |
  kubectl --context "$KUBE_CONTEXT" -n "$NS" apply -f -
```

After Kubernetes projects the file, rest-server checks it on requests at most once per 30 seconds. Verify the new credential succeeds and the former one fails; this is not immediate revocation. For urgent revocation, [stop first](#stop-and-start) and confirm drainage. Reload does not reconstruct repositories or invalidate repository input identity.

## Scheduled replication

Start with two working endpoints with independent storage, credentials and TLS. For a new secondary, follow [Seed a new secondary from the primary](#seed-a-new-secondary-from-the-primary) during installation.

On the primary, [prepare chart-backed operations](#prepare-chart-backed-operations). Choose an unused copy name, the local repository, secondary host and repository, and the schedule and deadline. Materialize the secondary's `username`, `restPassword`, `password` and `ca.crt` from independent custody:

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

Copy jobs read the local source, lock source and destination natively, skip matching copies and never mirror deletions. The example deadline is one hour; jobs have no retry or unlock step. Do not overlap copies of the same pair or copy back to the same repository. A generation change cancels old work; do not rotate mounted credentials during required copies.

After Job success, use the secondary's [maintenance procedure](#native-maintenance) for a full-data check, then [restore the selected point](#recover-from-the-secondary) through HTTPS. A no-op copy does not prove recent capture. Monitor the newest usable secondary point's original capture time, failed or overdue jobs, and capacity through alerts outside the covered failure domain. Primary retention must cover the accepted copy outage. Deleting a secondary point does not prevent the next copy from adding it back while it remains at the primary.

## Recover from the secondary

Restore files directly from the surviving endpoint; no primary is required. On the recovery host, select the secondary URL, protected directory with its `username`, `restPassword`, `password` and `ca.crt`, and restore path. Use the secondary's full snapshot ID: copy preserves tree and originating `original` metadata, but IDs can differ, and `original` can refer to an earlier source.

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

Check restored contents against what you selected. Use strict `list`/`cat` when diagnosing damaged history; `snapshots --json` can omit unreadable objects with a warning. For an application, follow its own reconstruction procedure and verify data and identity. File restore alone is not application acceptance.

## Replace an endpoint on fresh storage

Start with independently retained configuration and primary credentials, a verified secondary for each declared repository and a target cluster with capacity for a fresh namespace and claim. A second namespace on the same host is not provider-loss protection. Authorize interruption, accepted data loss, final-write handling and retirement before proceeding.

The operator owns [source isolation, activation and any returning source](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#service-authority-and-promotion) under the [responsibility boundaries](https://github.com/bartlapp/bartl-app/blob/main/docs/application-contract.md#responsibility-boundaries). The package does not discover, contact or retire a predecessor. DNS changes and unreachability do not establish isolation; withhold production activation if isolation is unresolved.

For a reachable source, [prepare its chart-backed operations](#prepare-chart-backed-operations). For a lost source, use the [retained installation root](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#working-files-and-context) with `WORK_DIR` and `VALUES` loaded; do not connect to its cluster.

Resolve latest stable before interrupting a reachable source. Check the target release supports the retained history; do not assume a downgrade works. Retain the selected artifact for this operation. Reuse an exact package match or choose an unused key:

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

If reachable, stop consumer publication, finish and verify required final copies, confirm [maintenance has ended](#maintenance-completion-and-interruption) and preserve logs before stopping the endpoint. For an already configured copy, use only the last four commands in the [replication block](#scheduled-replication) with its retained `COPY` name. Exclude other intent writers. For a lost or already retired source, skip the block below and use independent isolation controls.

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

For a reachable source, confirm its route is absent and endpoint, lifecycle and copy processes have ended. Keep the claim intact and prevent automation from restarting it.

If you skipped the reachable-source block, select the retained source key and directory from independent custody:

```bash
export SOURCE_DEPLOYMENT=restic
export SOURCE_DIR="$WORK_DIR/clusters/cluster-1/applications/restic"
```

Restore that directory's `protected/` files before continuing. These local inputs do not establish source isolation.

### Prepare the target

Choose the target placement and a `SECONDARY_INPUTS` directory containing a subdirectory per local repository, each with the surviving endpoint's `username`, `restPassword`, `password` and `ca.crt`. Inspect the retained repository and copy destinations:

```bash
INSTANCE=$(yq -er '.deployments[strenv(SOURCE_DEPLOYMENT)].instance' "$VALUES")
export INSTANCE
yq '.services[strenv(INSTANCE)] | pick(["repositories", "replication"])' "$VALUES"
```

Keep any `recovery` binding that already selects the authorized surviving repository and reader Secret. Otherwise take the host and repository from the retained copy destination or surviving endpoint inventory, not from the local name. Repeat this block only for bindings that need selection:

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

[Verify reader access and recover a point](#recover-from-the-secondary) for each selected history. Keep replication settings unchanged until the block below saves them and suspends the schedules:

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

At the next prompt, direnv has loaded the replacement. Keep `SOURCE_DIR`, `SECONDARY_INPUTS` and `CAPACITY` in the shell. Preserve `replication-before-replacement.yaml` under `SOURCE_DIR` across shells, workstations and retries; a retry on another empty target must restore the original settings, not the suspended ones. Render target connections, create storage and prepare credential copies:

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

After copying the inputs, rebind only existing file destinations so retrieval and rotation use the target. Preserve encrypted entries, owners and other consumers. Skip this step if you have no protected-input bindings:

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

Run the [installation validator](https://github.com/bartlapp/bartl-app/blob/main/docs/operator-manual.md#check-changes-to-installationyaml). The target uses the original repository encryption and transport credentials. [Rebuild the password file](#reconstruct-endpoint-authentication), then use the second block of [Create runtime credential copies](#create-runtime-credential-copies) to create only the authentication Secret.

Compare the target PVC UID and backing PV with the retained source identities to confirm independent storage. Do not copy ownership annotations, failure markers or the source namespace's certificate Secret.

[Prepare the endpoint certificate](#prepare-the-endpoint-certificate) in the target context and namespace using its rendered Secret name and the unchanged hostname. Keep the certificate owner and CA unless an authorized change selects otherwise. Require a valid target certificate and its Secret before installation.

Confirm source isolation before using this production route sequence; isolated reconstruction itself does not depend on proof of exclusion. Inspect the existing RRset before pointing the hostname at the target ingress:

```bash
kubectl --context "$KUBE_CONTEXT" -n kube-system get service traefik -o wide
INGRESS_IPV4=$(kubectl --context "$KUBE_CONTEXT" -n kube-system get service traefik -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
printf '%s -> %s\n' "$RESTIC_HOST" "$INGRESS_IPV4"
dig "$RESTIC_HOST" A +trace
dig @1.1.1.1 +short "$RESTIC_HOST" A
dig @8.8.8.8 +short "$RESTIC_HOST" A
```

For hosting.de, use Base's [Change a service address](https://github.com/bartlapp/base-k3s/blob/main/README.md#change-a-service-address) when the independently retained source assignment is available. Set `DNS_HOST="$RESTIC_HOST"`, `DNS_IPV4="$INGRESS_IPV4"` and `DNS_SOURCE_IPV4` to that source IPv4 address, and preserve record ID and TTL. Require authoritative and public answers for the target, with no conflicting AAAA, before HTTPS acceptance.

Keep consumer publication stopped. The route enables acceptance, not certificate issuance; the controller withholds repository serving until reconstruction succeeds.

### Reconstruct and accept

[Create new target intent](#create-application-intent) with `INITIAL_RUNNING=true`, independent of the source's stop, then install:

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

The worker checks all reconstructed data and snapshot correspondence. Compare it with the authorized secondary inventory, restore an older point and compare bytes, then [verify a new backup and restore](#verify-repository-access-from-a-client) using the target account. Confirm that this account cannot delete or overwrite backup contents. A confirmed empty secondary can yield a Ready but empty target; verify the expected history rather than relying on Ready alone.

After acceptance, create the replication destination Secrets from their named custody paths. Restore the exact previous schedule settings, including intentional suspensions and omitted defaults:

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

Verify schedules and suspension settings before removing the temporary file with `rm "$REPLICATION_BEFORE"` and resuming consumer publication. Leave the source stopped. If the target may have accepted new writes, establish authoritative history before any source return.

If work fails, inspect native logs. A lost acknowledgement or failed observation does not establish data damage. After correcting the cause, stop then start to reobserve retained state. If a reconstruction marker remains, preserve diagnostics and retry on another empty target; do not clear the marker. Native backend retries can run for 15 minutes per operation; client timeout does not cancel them.

## Supported uninstall

[Load retained context](#load-retained-context); no chart is needed. Confirm authorized removal, retained configuration, credentials and history, and no competing intent writer. Close consumer publication, finish required replication, [confirm maintenance has ended](#maintenance-completion-and-interruption) and save needed logs. Keep the controller running through application deletion.

**Permanent retirement only:** capture the installed hostname and TLS binding before removing the route. Use live placement, not local declarations or shared settings that may already describe a replacement. For [retained-state reinstall](#reinstall-retained-state), skip this capture and retain the hostname, certificate and Secret.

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

Keep these inputs through cleanup. If the route is absent or access is unavailable, use independently retained, verified bindings and inspect the exact provider assignments. Do not guess from shared values or current DNS, recreate a route or start a retired source. Missing identity or ownership blocks cleanup. Run the live uninstall below only if source access is available:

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

Require no executing endpoint, lifecycle or copy Pods before removing the application and controller:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" delete resticapplication/backup-restic --wait=true --timeout=3m
helm uninstall "$RELEASE" --kube-context "$KUBE_CONTEXT" -n "$NS" --wait --timeout=3m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get pvc "$CLAIM"
kubectl --context "$KUBE_CONTEXT" -n "$NS" get secrets
```

Finalization releases only this application's claim binding after drainage; ordinary stop retains it. The PVC, data, Secrets and shared CRD survive. A reconstruction marker stays on disk and still blocks startup. If finalization times out, inspect it; do not remove the finalizer.

### Clean up after permanent retirement

Use the captured or independently verified hostname and TLS binding. If those inputs are missing, do not dispose of the namespace or cluster. Follow Base's [certificate removal](https://github.com/bartlapp/base-k3s/blob/main/docs/k3s.md#remove-application-certificate), keeping issuer, controller, webhook and keys available through challenge cleanup. Then [remove unused DNS assignments](https://github.com/bartlapp/base-k3s/blob/main/README.md#remove-unused-service-dns-assignments) for `RESTIC_HOST`. Keep certificates and names used by a replacement. Remove only inspected, exclusively owned DNS values and verify provider and authoritative/public absence.

Dispose of data or infrastructure only under separate authorization. Namespace deletion removes retained PVCs and Secrets and may destroy storage. Never delete the shared CRD as application cleanup. [Cluster removal](https://github.com/bartlapp/base-k3s/blob/main/README.md#remove-the-selected-cluster) destroys node-local data.

### Reinstall retained state

After successful finalization and uninstall, reuse the intact claim, configuration and Secrets. Require no failed-state marker or competing owner. [Prepare chart-backed operations](#prepare-chart-backed-operations) without inspecting the deliberately removed CR. Verify the retained TLS Secret still covers the hostname with a valid certificate; renew through its external owner if needed. [Create new intent](#create-application-intent) with `INITIAL_RUNNING=true`, then reinstall:

```bash
helm install "$RELEASE" "$CHART" --server-side=false --kube-context "$KUBE_CONTEXT" -n "$NS" -f "$VALUES" \
  --set-string deployment="$DEPLOYMENT" --wait=legacy --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Ready --timeout=30m
kubectl --context "$KUBE_CONTEXT" -n "$NS" get resticapplication/backup-restic -o json | \
  jq -e '.metadata.generation as $g | .status.observedGeneration == $g and
    any(.status.conditions[]; .type == "Ready" and .status == "True" and .observedGeneration == $g)'
```

Require unchanged repository identity and history, an older-point restore and a new backup. Do not recreate credentials or storage.

## Native maintenance

Use the selected cluster-administrator context, the repository's existing encryption key and enough RAM, temporary disk and repack space. Deletion requires explicit retention authority. This path uses RBAC and direct storage access; the consumer's HTTP account cannot do it.

Stop conflicting publications and finish required replication, then [stop the endpoint](#stop-and-start) and confirm drainage. Keep `spec.running=false` throughout. On the workstation, [prepare the declarations](#prepare-chart-backed-operations), select the repository and derive its storage binding:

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

The new prompt is inside an attached maintenance Pod. Only the selected key is mounted, but the claim contains all repositories; never mount it into an application. The Pod serves no network traffic and has no restart or retry owner. While it uses the claim, the controller reports drainage pending and does not cancel the work. Remove the Pod before restarting or removing the endpoint.

### Check repository integrity

Inside that shell, keep each command in the foreground and inspect its exit status:

```sh
restic check --read-data
restic snapshots
```

Require a successful full-data check. Size memory and temporary storage for real history, not a small fixture; see the [upstream sizing guidance](https://github.com/restic/restic/blob/v0.19.1/doc/047_tuning_parameters.rst).

### Delete an authorized recovery point

Select the authorized full snapshot ID from the native inventory. Retention is independent at each endpoint; [replication can copy deleted points back](#scheduled-replication).

```sh
FULL_SNAPSHOT_ID=REPLACE_WITH_SELECTED_64_CHARACTER_ID
restic cat snapshot "$FULL_SNAPSHOT_ID"
restic forget --prune "$FULL_SNAPSHOT_ID"
restic list snapshots
restic check
```

Require native command success, target ID absent, intended points retained and a successful integrity check.

Append-only is not immutable storage. It does not prevent host compromise, capacity exhaustion or malicious additions. A compromised client can add forged snapshots and timestamps so count-based or newest-per-period policies delete good points.

[Upstream recommends `forget --keep-within`](https://restic.readthedocs.io/en/stable/060_forget.html#security-considerations-in-append-only-mode) with a correct administrator clock. It keeps all points during the chosen window, but `--keep-within 7d` run eight days after the last good point can still delete all legitimate history. Inspect unexpected points and timestamps and preview policy effects with `--dry-run`. The package does not choose retention or schedule deletion.

### Maintenance completion and interruption

Run `exit` when maintenance finishes. Back on the workstation, confirm that the Pod has gone and the endpoint remains stopped:

```bash
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait "pod/$MAINTENANCE_POD" --for=delete --timeout=5m
kubectl --context "$KUBE_CONTEXT" -n "$NS" wait resticapplication/backup-restic --for=condition=Stopped --timeout=5m
```

Only then [start the endpoint](#stop-and-start) and resume paused publication. No maintenance work is queued for restart.

After losing the terminal or API connection, inspect the exact Pod. Reattach with `kubectl attach -it "$MAINTENANCE_POD" --context "$KUBE_CONTEXT" -n "$NS"` or deliberately end it with ordinary `kubectl delete pod` and confirm termination. Never force-delete to claim drainage. An unreachable worker leaves execution unresolved: keep the endpoint stopped.

Use `restic unlock` only after confirming the lock holder ended. After interrupted `forget --prune`, open a new maintenance shell and inspect `restic list snapshots`. If the authorized ID is already absent, run `restic prune`, then `restic check`; repeating `forget --prune` for an absent ID does not prune. Interrupted prune does not roll back deletion. Never invoke unsafe no-space recovery automatically.

## Why the remaining coordination exists

ReadWriteOnce alone does not exclude same-node writers. The PVC binding and native filesystem lock exclude conflicting lifecycle owners. A disk marker prevents serving partly initialized or copied data because native `init` and `copy` do not commit together. Repository input identity includes encryption keys, not TLS or transport credentials.

Retained startup uses `restic cat config`, not a full scan; use [native maintenance](#native-maintenance) for integrity checks. Worker admission prevents delayed Jobs from starting after stop; Kubernetes terminates admitted workloads. Check current-generation status and workload drainage rather than assuming a stop request ended execution.

## Helm inputs and connections

See [the schema](chart/interface.schema.json) and [defaults](chart/defaults.yaml) for static configuration. `deployment` selects the placement and package, checks the Helm target and version, and applies only the `ingressEnabled` deployment override. Omit a field to restore its default or derivation; maps merge by key, lists replace and explicit `false` stays false. Unknown selected-service fields fail; unrelated entries are untouched.

Restic needs no `resolved` input. Without a deployment record, use direct `instance` selection; the service's optional `release` checks the chart version. `running` and `replicas` are invalid service fields and deployment overrides. The chart supports one endpoint; only CR `spec.running` sets runtime intent. It defaults to true on CR creation and Helm omits it.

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

The offline output names the hostname, URL, native username, shared authentication Secret, encryption Secrets and maintenance claim/path. It creates no resources, credentials or backups. TLS belongs to ingress, outside the application CR and the controller's Secret permissions. Related interface work: [bartl-app#7](https://github.com/bartlapp/bartl-app/issues/7).

## Qualification and maintenance

Use the [release record](https://github.com/bartlapp/bartl-restic/releases) matching the selected chart for artifact and procedure identities, exercised behavior, reused evidence and limits.

### Qualification and test output

Use `go test ./...` and `node tests/chart.mjs` offline. Native Restic 0.19.1 on PATH enables `TestIdleLifecycleAddsFirstNativeRepository`; otherwise that integration case skips. Run native integration only in the authorized lab.

To qualify a retained candidate, set `BARTL_RESTIC_CHART` to its absolute archive path and compare SHA-256 with the independently retained checksum:

```bash
openssl dgst -sha256 "$BARTL_RESTIC_CHART"
```

Stop on mismatch. In [Prerequisites and release](#prerequisites-and-release), replace only the `helm pull` line:

```bash
tar -xzf "$BARTL_RESTIC_CHART" -C "$CHART_STAGE"
```

Keep version detection and both interface guards. Continue at [Configure a new endpoint](#configure-a-new-endpoint) with the lab identity and isolated TLS. Record candidate use separately from verification of public acquisition after publication.

For replacement qualification with the same retained archive, run the target-acquisition block with its `helm pull` command replaced by:

```bash
tar -xzf "$BARTL_RESTIC_CHART" -C "$TARGET_STAGE"
```

Keep version detection, both interface guards and package-entry selection unchanged.

For live checks, install the exact candidate with synthetic `alpha` and `beta` repositories, distinct keys and a real ingress hostname on an explicitly authorized disposable Hetzner host. For the renewal exercise, use automated Let's Encrypt staging issuance, a cert-manager Certificate named like the TLS Secret and test-client-only trust. Provisioning, DNS, budget and disposal stay with the lab owner.

Run on the disposable K3s node with root access to the CRI socket, Node.js, kubectl, Helm, yq, OpenSSL and cmctl. The restart exercise uses bundled `crictl` to stop the observed rest-server container; signalling PID 1 from inside its namespace is not the same test. Supply the selected installation inputs:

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

The runner checks authentication, isolation, append-only contents, locks, backup/recovery, backend access, served certificate renewal during transfer, intentional stop, native termination, restart during API observation loss, storage maintenance and retained-state reinstall. It uses named probes and stdout only. Require the candidate's actual runtime image; an older image cannot qualify changed code.

After correcting a fixture, repeat only the affected phase on a Ready endpoint, for example `node --test --test-name-pattern='observation and native maintenance' tests/native-lab.mjs`. Each run creates a distinct synthetic point. Reuse results only for unchanged product bytes and behavior.

The runner leaves the endpoint stopped. For replication, [start it](#stop-and-start) and [prepare a separate secondary](#scheduled-replication). Set `suspend: true` for the selected test schedule. Supply `BARTL_RESTIC_SECONDARY_NAMESPACE`, `BARTL_RESTIC_SECONDARY_APPLICATION`, `BARTL_RESTIC_SECONDARY_HOST` and `BARTL_RESTIC_SECONDARY_INPUTS` for that installation and `BARTL_RESTIC_COPY` from the primary declaration:

```bash
node tests/replication.mjs
```

This checks copying with independent keys, idempotence, authentication failure and byte-correct secondary recovery after primary stop. A single-node lab does not establish host or provider independence. Unit regressions cover ownership, stale workers, incomplete transitions and observation loss.

Probe resources are removed, but the installations and synthetic history remain. Inspect failed native results and live resources before continuing. Use the owning package's removal procedure and authorized data disposal, then remove lab DNS, infrastructure, temporary credentials and tools. Keep only the selected artifacts and source versions.

## Release maintenance

Publish immutable OCI packages under `ghcr.io/bartlapp` independently of private source access. Never overwrite releases or silently change visibility or team access.

1. Inspect live repository policy/access and package authority before authorized remote writes. Publication needs `write:packages`; new public package visibility requires explicit approval and an administrator.
2. Commit release changes separately. When executable code changes, build on an authorized Hetzner host with `Dockerfile`, `--platform linux/amd64`, `--provenance=false`, `--build-arg VERSION=VERSION` and `--build-arg REVISION=FULL_SOURCE_SHA`. Retain source and OCI archives outside Git.
3. Set chart version and pin the retained image manifest digest. Stage `chart/` with root LICENSE/NOTICE, then package once. Retain the chart archive and checksum.
4. Publish those retained bytes with digest preservation and isolated temporary credentials. Do not rebuild/repackage between qualification and publication.
5. With empty registry credentials, acquire chart/image and verify identities. For changed runtime or deployment behavior, smoke-install on an authorized disposable Hetzner cluster: check current-generation admission, authenticated backup/restore, stop/start and actual runtime image IDs. A stable promotion may reuse a live-qualified candidate's results when runtime image digests are unchanged and archive-content/render comparisons prove that only release metadata differs. Identify the qualified candidate and reused scope explicitly; do not claim a new live run of the stable wrapper.
6. Keep exact artifacts, results, material limits and cleanup/budget outcome [with the release](https://github.com/bartlapp/bartl-app/blob/main/docs/how-to-bartlize.md#keep-the-evidence-with-the-release). Use the permitted integration workflow, preserve independently referenced evidence versions, keep raw output outside Git and remove disposable infrastructure.

Original code/configuration use [Apache-2.0](LICENSE); documentation uses CC-BY-4.0 as stated in [NOTICE](NOTICE). Upstream components retain their own terms.

## Sources

- [Restic: copying repositories](https://restic.readthedocs.io/en/stable/045_working_with_repos.html#copying-snapshots-between-repositories).
- [rest-server 0.14.0](https://github.com/restic/rest-server/blob/v0.14.0/README.md).
- [Restic 0.19.1 copy/locks](https://github.com/restic/restic/blob/v0.19.1/cmd/restic/cmd_copy.go), [retry defaults](https://github.com/restic/restic/blob/v0.19.1/internal/global/global.go) and [strict object inventory](https://github.com/restic/restic/blob/v0.19.1/cmd/restic/cmd_list.go).
