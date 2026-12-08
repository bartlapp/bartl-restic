package controller

import (
	"context"
	"reflect"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
)

func TestNativeEndpointHasNoUnauthenticatedOrWritableListener(t *testing.T) {
	r, a := fixture(t)
	step(t, r)
	d := new(appsv1.Deployment)
	if err := r.Get(context.Background(), r.key(a.Name), d); err != nil {
		t.Fatal(err)
	}
	p := d.Spec.Template.Spec
	if len(p.Containers) != 1 || len(p.InitContainers) != 0 || p.ServiceAccountName != "" || p.AutomountServiceAccountToken == nil || *p.AutomountServiceAccountToken {
		t.Fatalf("serving depends on custom supervision or API access: %+v", p)
	}
	c := p.Containers[0]
	if !reflect.DeepEqual(c.Command, []string{"rest-server"}) || !reflect.DeepEqual(c.Args, []string{"--path", "/data", "--listen", ":8000", "--htpasswd-file", "/auth/htpasswd", "--private-repos", "--append-only"}) {
		t.Fatalf("native boundary changed: %+v", c)
	}
	for _, v := range p.Volumes {
		if v.Secret != nil && v.Secret.SecretName != a.Spec.AuthSecret {
			t.Fatalf("serving mounts TLS or encryption inputs: %+v", v)
		}
	}
	policy := new(networkingv1.NetworkPolicy)
	if err := r.Get(context.Background(), r.key(a.Name), policy); err != nil {
		t.Fatal(err)
	}
	if len(policy.Spec.Ingress) != 1 || len(policy.Spec.Ingress[0].From) != 1 {
		t.Fatal("backend admission must select only ingress")
	}
	peer := policy.Spec.Ingress[0].From[0]
	if peer.NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] != "kube-system" || peer.PodSelector.MatchLabels["app.kubernetes.io/name"] != "traefik" || policy.Spec.Ingress[0].Ports[0].Port.IntVal != 8000 {
		t.Fatal("backend admission is not the supported ingress path")
	}
	svc := new(corev1.Service)
	if err := r.Get(context.Background(), r.key(a.Name), svc); err != nil {
		t.Fatal(err)
	}
	if len(svc.Spec.Ports) != 1 || svc.Spec.Ports[0].Port != 8000 {
		t.Fatal("unexpected endpoint listener")
	}
}

func TestTransportChangesDoNotInvalidateRepositoryInputs(t *testing.T) {
	r, a := fixture(t)
	pvc := assertClaimOwner(t, r, string(a.UID))
	before, err := r.inputHash(context.Background(), a, pvc)
	if err != nil {
		t.Fatal(err)
	}
	a.Spec.AuthSecret = "rotated-transport"
	renewTLS(t, r)
	key := new(corev1.Secret)
	if err := r.Get(context.Background(), r.key("key"), key); err != nil {
		t.Fatal(err)
	}
	key.Labels = map[string]string{"metadata-only": "changed"}
	if err := r.Update(context.Background(), key); err != nil {
		t.Fatal(err)
	}
	after, err := r.inputHash(context.Background(), a, pvc)
	if err != nil || after != before {
		t.Fatalf("transport or metadata changed repository identity: %v", err)
	}
	key.Data = map[string][]byte{"password": []byte("different-encryption-key")}
	if err := r.Update(context.Background(), key); err != nil {
		t.Fatal(err)
	}
	after, err = r.inputHash(context.Background(), a, pvc)
	if err != nil || after == before {
		t.Fatal("encryption key change was ignored")
	}
}
