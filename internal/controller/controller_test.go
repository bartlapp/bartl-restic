package controller

import (
	"context"
	"testing"

	api "github.com/bartlapp/bartl-restic/api/v1alpha2"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
)

func fixture(t *testing.T) (*Reconciler, *api.ResticApplication) {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := clientgoscheme.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	if err := api.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	a := &api.ResticApplication{ObjectMeta: metav1.ObjectMeta{Name: "backup", Namespace: "test", UID: "app-uid", Generation: 1, Finalizers: []string{finalizer}}, Spec: api.Spec{Running: true, ExistingClaim: "data", TLSSecret: "tls", Image: "worker:qualified", Repositories: []api.Repository{{Name: "alpha", AuthSecret: "auth", PasswordSecret: "key"}}}}
	pvc := &corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "data", Namespace: a.Namespace, UID: "pvc-uid", Annotations: map[string]string{claimOwner: string(a.UID)}}}
	objects := []client.Object{a, pvc}
	for _, name := range []string{"tls", "auth", "key"} {
		objects = append(objects, &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: a.Namespace}})
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&api.ResticApplication{}, &appsv1.Deployment{}, &batchv1.Job{}).WithObjects(objects...).Build()
	r := &Reconciler{Client: c, Scheme: scheme, Namespace: a.Namespace, Name: a.Name}
	hash, err := r.inputHash(context.Background(), a, pvc)
	if err != nil {
		t.Fatal(err)
	}
	a.Status = api.Status{State: "Ready", ObservedGeneration: 1, Operation: &api.Operation{ID: "old-operation", JobName: "old-job", JobUID: "old-job-uid", PVCUID: string(pvc.UID), Generation: 1, InputHash: hash, Result: "Succeeded"}}
	if err := c.Status().Update(context.Background(), a); err != nil {
		t.Fatal(err)
	}
	return r, a
}
func step(t *testing.T, r *Reconciler) *api.ResticApplication {
	t.Helper()
	ctx := context.Background()
	if _, err := r.Reconcile(ctx, ctrl.Request{NamespacedName: r.key(r.Name)}); err != nil {
		t.Fatal(err)
	}
	a := new(api.ResticApplication)
	if err := r.Get(ctx, r.key(r.Name), a); err != nil {
		t.Fatal(err)
	}
	return a
}
func noEndpoint(t *testing.T, r *Reconciler) {
	t.Helper()
	err := r.Get(context.Background(), r.key(r.Name), new(appsv1.Deployment))
	if !apierrors.IsNotFound(err) {
		t.Fatalf("unsafe endpoint admitted: %v", err)
	}
}

func renewTLS(t *testing.T, r *Reconciler) {
	t.Helper()
	secret := new(corev1.Secret)
	if err := r.Get(context.Background(), r.key("tls"), secret); err != nil {
		t.Fatal(err)
	}
	before := secret.ResourceVersion
	secret.Data = map[string][]byte{"tls.crt": []byte("renewed certificate"), "tls.key": []byte("renewed key")}
	if err := r.Update(context.Background(), secret); err != nil {
		t.Fatal(err)
	}
	if secret.ResourceVersion == before {
		t.Fatal("fixture did not advance TLS Secret resource version")
	}
}

func TestTLSRenewalDrainsAndReadmitsBeforeServing(t *testing.T) {
	r, a := fixture(t)
	ctx := context.Background()
	a = step(t, r)
	oldHash := a.Status.Operation.InputHash
	d := new(appsv1.Deployment)
	if err := r.Get(ctx, r.key(a.Name), d); err != nil {
		t.Fatal(err)
	}
	d.Status = appsv1.DeploymentStatus{ObservedGeneration: d.Generation, Replicas: 1, ReadyReplicas: 1, AvailableReplicas: 1}
	if err := r.Status().Update(ctx, d); err != nil {
		t.Fatal(err)
	}
	cron := &batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: "copy", Namespace: a.Namespace, UID: "copy-cron"}}
	if err := ctrl.SetControllerReference(a, cron, r.Scheme); err != nil {
		t.Fatal(err)
	}
	if err := r.Create(ctx, cron); err != nil {
		t.Fatal(err)
	}
	copyJob := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{Name: "copy-running", Namespace: a.Namespace, UID: "copy-job"}}
	if err := ctrl.SetControllerReference(cron, copyJob, r.Scheme); err != nil {
		t.Fatal(err)
	}
	if err := r.Create(ctx, copyJob); err != nil {
		t.Fatal(err)
	}
	copyPod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "copy-running-pod", Namespace: a.Namespace},
		Spec: corev1.PodSpec{Volumes: []corev1.Volume{{Name: "data", VolumeSource: corev1.VolumeSource{
			PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: a.Spec.ExistingClaim},
		}}}}}
	if err := ctrl.SetControllerReference(copyJob, copyPod, r.Scheme); err != nil {
		t.Fatal(err)
	}
	if err := r.Create(ctx, copyPod); err != nil {
		t.Fatal(err)
	}
	renewTLS(t, r)
	a = step(t, r)
	if a.Status.State != "Starting" || a.Status.Operation.ID != "old-operation" {
		t.Fatalf("renewal bypassed drainage: %+v", a.Status)
	}
	if err := r.Get(ctx, r.key(a.Name), d); err != nil {
		t.Fatal(err)
	}
	if *d.Spec.Replicas != 0 {
		t.Fatal("renewal did not stop endpoint")
	}
	svc := new(corev1.Service)
	if err := r.Get(ctx, r.key(a.Name), svc); err != nil {
		t.Fatal(err)
	}
	if svc.Spec.Selector[appLabel] != "stopped-"+string(a.UID) {
		t.Fatal("renewal did not withdraw repository access")
	}
	if err := r.Get(ctx, r.key(cron.Name), cron); err != nil || cron.Spec.Suspend == nil || !*cron.Spec.Suspend {
		t.Fatalf("renewal did not suspend copies: %v", err)
	}
	if err := r.Get(ctx, r.key(copyJob.Name), new(batchv1.Job)); !apierrors.IsNotFound(err) {
		t.Fatalf("renewal did not delete executing copy Job: %v", err)
	}
	d.Status = appsv1.DeploymentStatus{ObservedGeneration: d.Generation}
	if err := r.Status().Update(ctx, d); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	if a.Status.Operation.ID != "old-operation" {
		t.Fatal("renewal admitted checks while a copy Pod still used storage")
	}
	if err := r.Delete(ctx, copyPod); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	if a.Status.Operation.ID == "old-operation" || a.Status.Operation.InputHash == oldHash || a.Status.Operation.Result != "Running" {
		t.Fatalf("renewal did not admit fresh native checks: %+v", a.Status.Operation)
	}
	job := new(batchv1.Job)
	if err := r.Get(ctx, r.key(a.Status.Operation.JobName), job); err != nil {
		t.Fatal(err)
	}
	job.UID = "renewal-check-job"
	if err := r.Update(ctx, job); err != nil {
		t.Fatal(err)
	}
	a = step(t, r) // Bind the Job UID.
	a = step(t, r) // Release the suspended native worker.
	if err := r.Get(ctx, r.key(job.Name), job); err != nil {
		t.Fatal(err)
	}
	if *job.Spec.Suspend {
		t.Fatal("renewal checks never became executable")
	}
	if err := r.Get(ctx, r.key(a.Name), d); err != nil || *d.Spec.Replicas != 0 {
		t.Fatalf("endpoint reopened before native success: %v", err)
	}
	job.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}
	if err := r.Status().Update(ctx, job); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	if a.Status.Operation.Result != "Succeeded" {
		t.Fatal("native result not accepted")
	}
	a = step(t, r)
	if err := r.Get(ctx, r.key(a.Name), d); err != nil || *d.Spec.Replicas != 1 {
		t.Fatalf("endpoint not restarted after native checks: %v", err)
	}
	d.Status = appsv1.DeploymentStatus{ObservedGeneration: d.Generation, Replicas: 1, ReadyReplicas: 1, AvailableReplicas: 1}
	if err := r.Status().Update(ctx, d); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	if a.Status.State != "Ready" {
		t.Fatalf("renewed endpoint not Ready: %+v", a.Status)
	}
}

func TestTLSRenewalNeverOverridesStop(t *testing.T) {
	for _, admitted := range []bool{false, true} {
		t.Run(map[bool]string{false: "before admission", true: "during admission"}[admitted], func(t *testing.T) {
			r, a := fixture(t)
			ctx := context.Background()
			renewTLS(t, r)
			if admitted {
				a = step(t, r)
				if a.Status.Operation.Result != "Running" {
					t.Fatal("fixture did not admit renewal checks")
				}
			}
			a.Spec.Running = false
			a.Generation++
			if err := r.Update(ctx, a); err != nil {
				t.Fatal(err)
			}
			a = step(t, r)
			a = step(t, r)
			noEndpoint(t, r)
			if a.Status.State != "Stopped" || a.Spec.Running {
				t.Fatalf("renewal overrode stop: %+v", a.Status)
			}
			jobs := new(batchv1.JobList)
			if err := r.List(ctx, jobs); err != nil {
				t.Fatal(err)
			}
			if len(jobs.Items) != 0 {
				t.Fatal("stopped renewal left executable native work")
			}
			if admitted && (a.Status.Operation == nil || a.Status.Operation.Result != "Failed") {
				t.Fatal("stop lost interrupted admission result")
			}
		})
	}
}
func TestCompletedStopRequiresFreshNativeAdmission(t *testing.T) {
	r, a := fixture(t)
	ctx := context.Background()
	a.Spec.Running = false
	a.Generation = 2
	if err := r.Update(ctx, a); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	if a.Status.State != "Stopped" {
		t.Fatalf("stop not completed: %s", a.Status.State)
	}
	// A restarted controller must not use the old success to serve an offline-modified PVC.
	r = &Reconciler{Client: r.Client, Scheme: r.Scheme, Namespace: r.Namespace, Name: r.Name}
	a.Spec.Running = true
	a.Generation = 3
	if err := r.Update(ctx, a); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	a = step(t, r)
	noEndpoint(t, r)
	if a.Status.Operation == nil || a.Status.Operation.ID == "old-operation" || a.Status.Operation.Result != "Running" {
		t.Fatalf("fresh observation not admitted: %+v", a.Status.Operation)
	}
}
func TestStaleCompletionAndForeignClaimCannotServe(t *testing.T) {
	for _, fault := range []string{"job UID", "operation generation", "PVC owner", "missing job"} {
		t.Run(fault, func(t *testing.T) {
			r, a := fixture(t)
			ctx := context.Background()
			a.Status.State = "Starting"
			a.Status.Operation.Result = "Running"
			job := r.lifecycleJob(a)
			job.UID = types.UID(a.Status.Operation.JobUID)
			job.Spec.Suspend = ptr(false)
			job.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}
			switch fault {
			case "job UID":
				job.UID = "replacement-job"
			case "operation generation":
				a.Generation = 2
				if err := r.Update(ctx, a); err != nil {
					t.Fatal(err)
				}
			case "PVC owner":
				pvc := new(corev1.PersistentVolumeClaim)
				if err := r.Get(ctx, r.key("data"), pvc); err != nil {
					t.Fatal(err)
				}
				pvc.Annotations[claimOwner] = "other-app"
				if err := r.Update(ctx, pvc); err != nil {
					t.Fatal(err)
				}
			}
			// Spec Update restores the persisted status in the fake client; explicitly
			// persist the old-generation running admission after changing the spec.
			a.Status.State = "Starting"
			a.Status.Operation.Result = "Running"
			if err := r.Status().Update(ctx, a); err != nil {
				t.Fatal(err)
			}
			if fault != "missing job" {
				if err := r.Create(ctx, job); err != nil {
					t.Fatal(err)
				}
			}
			a = step(t, r)
			noEndpoint(t, r)
			if a.Status.State != "Failed" {
				t.Fatalf("unsafe result not rejected: %+v", a.Status)
			}
		})
	}
}

func TestControllerRestartReusesSuccessfulAdmission(t *testing.T) {
	r, a := fixture(t)
	ctx := context.Background()
	r = &Reconciler{Client: r.Client, Scheme: r.Scheme, Namespace: r.Namespace, Name: r.Name}
	a = step(t, r)
	if a.Status.Operation == nil || a.Status.Operation.ID != "old-operation" || a.Status.Operation.Result != "Succeeded" {
		t.Fatalf("successful running admission discarded: %+v", a.Status.Operation)
	}
	d := new(appsv1.Deployment)
	if err := r.Get(ctx, r.key(a.Name), d); err != nil {
		t.Fatal(err)
	}
	if d.Spec.Replicas == nil || *d.Spec.Replicas != 1 {
		t.Fatal("endpoint not resumed")
	}
	jobs := new(batchv1.JobList)
	if err := r.List(ctx, jobs); err != nil {
		t.Fatal(err)
	}
	if len(jobs.Items) != 0 {
		t.Fatal("restart admitted fresh lifecycle work")
	}
}

func TestFailedAdmissionSurvivesStopAndRun(t *testing.T) {
	for _, result := range []string{"Failed", "Running"} {
		t.Run(result, func(t *testing.T) {
			r, a := fixture(t)
			ctx := context.Background()
			a.Status.Operation.Result = result
			a.Status.Operation.Reason = "native failure"
			if err := r.Status().Update(ctx, a); err != nil {
				t.Fatal(err)
			}
			a.Spec.Running = false
			a.Generation = 2
			if err := r.Update(ctx, a); err != nil {
				t.Fatal(err)
			}
			a = step(t, r)
			if a.Status.State != "Stopped" || a.Status.Operation == nil || a.Status.Operation.Result != "Failed" {
				t.Fatalf("stop cleared failure: %+v", a.Status)
			}
			reason := a.Status.Operation.Reason
			a.Spec.Running = true
			a.Generation = 3
			if err := r.Update(ctx, a); err != nil {
				t.Fatal(err)
			}
			a = step(t, r)
			a = step(t, r)
			noEndpoint(t, r)
			if a.Status.State != "Failed" || a.Status.Operation == nil || a.Status.Operation.ID != "old-operation" || a.Status.Operation.Reason != reason {
				t.Fatalf("run cleared failed admission: %+v", a.Status)
			}
		})
	}
}

func idleFixture(t *testing.T) (*Reconciler, *api.ResticApplication) {
	t.Helper()
	r, a := fixture(t)
	ctx := context.Background()
	a.Spec.Repositories = []api.Repository{}
	if err := r.Update(ctx, a); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"auth", "key"} {
		if err := r.Delete(ctx, &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: a.Namespace}}); err != nil {
			t.Fatal(err)
		}
	}
	pvc := new(corev1.PersistentVolumeClaim)
	if err := r.Get(ctx, r.key("data"), pvc); err != nil {
		t.Fatal(err)
	}
	hash, err := r.inputHash(ctx, a, pvc)
	if err != nil {
		t.Fatal(err)
	}
	a.Status.Operation.InputHash = hash
	if err := r.Status().Update(ctx, a); err != nil {
		t.Fatal(err)
	}
	return r, a
}

func TestIdleEndpointRequiresOnlyTLSAndRetainsClaimFence(t *testing.T) {
	r, a := idleFixture(t)
	a = step(t, r)
	d := new(appsv1.Deployment)
	if err := r.Get(context.Background(), r.key(a.Name), d); err != nil {
		t.Fatal(err)
	}
	secrets := []string{}
	for _, volume := range d.Spec.Template.Spec.Volumes {
		if volume.Secret != nil {
			secrets = append(secrets, volume.Secret.SecretName)
		}
	}
	if len(secrets) != 1 || secrets[0] != "tls" {
		t.Fatalf("idle endpoint needs repository credentials: %v", secrets)
	}
	pvc := new(corev1.PersistentVolumeClaim)
	if err := r.Get(context.Background(), r.key("data"), pvc); err != nil {
		t.Fatal(err)
	}
	if pvc.Annotations[claimOwner] != string(a.UID) {
		t.Fatal("idle endpoint lost PVC ownership")
	}
}

func TestIdleStopRestartRequiresFreshNativeAdmission(t *testing.T) {
	r, a := idleFixture(t)
	ctx := context.Background()
	a.Spec.Running = false
	a.Generation = 2
	if err := r.Update(ctx, a); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	if a.Status.State != "Stopped" || a.Status.Operation != nil {
		t.Fatalf("idle stop retained old admission: %+v", a.Status)
	}
	r = &Reconciler{Client: r.Client, Scheme: r.Scheme, Namespace: r.Namespace, Name: r.Name}
	a.Spec.Running = true
	a.Generation = 3
	if err := r.Update(ctx, a); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	noEndpoint(t, r)
	if a.Status.Operation == nil || a.Status.Operation.ID == "old-operation" || a.Status.Operation.Result != "Running" {
		t.Fatalf("idle resume bypassed native lifecycle: %+v", a.Status)
	}
	job := new(batchv1.Job)
	if err := r.Get(ctx, r.key(a.Status.Operation.JobName), job); err != nil {
		t.Fatal(err)
	}
	for _, volume := range job.Spec.Template.Spec.Volumes {
		if volume.Secret != nil {
			t.Fatalf("idle lifecycle needs a repository secret: %+v", volume)
		}
	}
}

func TestAddingFirstRepositoryInvalidatesIdleAdmission(t *testing.T) {
	r, a := idleFixture(t)
	ctx := context.Background()
	a.Spec.Repositories = []api.Repository{{Name: "alpha", AuthSecret: "new-auth", PasswordSecret: "new-key"}}
	a.Generation = 2
	if err := r.Update(ctx, a); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"new-auth", "new-key"} {
		if err := r.Create(ctx, &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: a.Namespace}}); err != nil {
			t.Fatal(err)
		}
	}
	a = step(t, r)
	noEndpoint(t, r)
	if a.Status.Operation == nil || a.Status.Operation.ID == "old-operation" || a.Status.Operation.Generation != 2 || a.Status.Operation.Result != "Running" {
		t.Fatalf("first repository reused idle success: %+v", a.Status)
	}
	job := new(batchv1.Job)
	if err := r.Get(ctx, r.key(a.Status.Operation.JobName), job); err != nil {
		t.Fatal(err)
	}
	foundKey := false
	for _, volume := range job.Spec.Template.Spec.Volumes {
		if volume.Secret != nil && volume.Secret.SecretName == "new-key" {
			foundKey = true
		}
	}
	if !foundKey {
		t.Fatal("first repository lifecycle lacks its independent native key")
	}
}

func TestStopConsumesOnlyBoundCompleteLifecycleResult(t *testing.T) {
	for _, fault := range []string{"none", "unfinished", "failed", "missing job", "job UID", "missing admitted UID", "application UID", "operation ID", "PVC annotation", "hash annotation", "PVC UID", "PVC owner", "changed input", "success counter only"} {
		t.Run(fault, func(t *testing.T) {
			r, a := fixture(t)
			ctx := context.Background()
			a.Status.Operation.Result = "Running"
			a.Status.State = "Starting"
			job := r.lifecycleJob(a)
			job.UID = types.UID(a.Status.Operation.JobUID)
			job.Spec.Suspend = ptr(false)
			job.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}
			switch fault {
			case "unfinished":
				job.Status.Conditions = nil
			case "failed":
				job.Status.Conditions = append(job.Status.Conditions, batchv1.JobCondition{Type: batchv1.JobFailed, Status: corev1.ConditionTrue})
			case "job UID":
				job.UID = "replacement"
			case "missing admitted UID":
				a.Status.Operation.JobUID = ""
			case "application UID":
				job.OwnerReferences[0].UID = "replacement"
			case "operation ID":
				job.Labels[operationLabel] = "replacement"
			case "PVC annotation":
				job.Annotations["restic.bartl.sh/pvc-uid"] = "replacement"
			case "hash annotation":
				job.Annotations["restic.bartl.sh/input-hash"] = "replacement"
			case "PVC UID", "PVC owner":
				pvc := assertClaimOwner(t, r, string(a.UID))
				if fault == "PVC UID" {
					pvc.UID = "replacement"
				} else {
					pvc.Annotations[claimOwner] = "replacement"
				}
				if err := r.Update(ctx, pvc); err != nil {
					t.Fatal(err)
				}
			case "success counter only":
				job.Status.Conditions = nil
				job.Status.Succeeded = 1
			}
			if err := r.Status().Update(ctx, a); err != nil {
				t.Fatal(err)
			}
			if fault != "missing job" {
				if err := r.Create(ctx, job); err != nil {
					t.Fatal(err)
				}
			}
			// Keep drainage pending so the persisted result can be inspected.
			pod := activeClaimPod("draining", a.Name)
			if err := r.Create(ctx, pod); err != nil {
				t.Fatal(err)
			}
			a.Spec.Running = false
			a.Generation++
			if fault == "changed input" {
				a.Spec.Image = "different"
			}
			if err := r.Update(ctx, a); err != nil {
				t.Fatal(err)
			}
			a = step(t, r)
			want := "Failed"
			if fault == "none" {
				want = "Succeeded"
			}
			if a.Status.State != "Stopping" || a.Status.Operation.Result != want {
				t.Fatalf("stop consumed wrong result: %+v", a.Status)
			}
			noEndpoint(t, r)
			// Restarting the coordinator cannot reopen access or admit work.
			r = &Reconciler{Client: r.Client, Scheme: r.Scheme, Namespace: r.Namespace, Name: r.Name}
			a = step(t, r)
			noEndpoint(t, r)
			if a.Spec.Running || a.Status.Operation.Result != want {
				t.Fatalf("restart changed stopped result: %+v", a)
			}
			if err := r.Delete(ctx, pod); err != nil {
				t.Fatal(err)
			}
			a = step(t, r)
			if fault == "unfinished" || fault == "success counter only" {
				// Native foreground Job deletion may need another observation.
				a = step(t, r)
			}
			if a.Status.State != "Stopped" {
				t.Fatalf("stop did not finish: %+v", a.Status)
			}
			if fault == "none" && a.Status.Operation != nil {
				t.Fatal("completed stop must require fresh native observation at explicit start")
			}
			if fault != "none" && (a.Status.Operation == nil || a.Status.Operation.Result != "Failed") {
				t.Fatal("stop discarded failed or uncertain mutation")
			}
		})
	}
}

func TestStaticChangeAndControllerRestartPreserveStop(t *testing.T) {
	r, a := fixture(t)
	a.Spec.Running = false
	a.Generation++
	if err := r.Update(context.Background(), a); err != nil {
		t.Fatal(err)
	}
	a = step(t, r)
	a.Spec.Image = "new-static-configuration"
	a.Generation++
	if err := r.Update(context.Background(), a); err != nil {
		t.Fatal(err)
	}
	r = &Reconciler{Client: r.Client, Scheme: r.Scheme, Namespace: r.Namespace, Name: r.Name}
	a = step(t, r)
	noEndpoint(t, r)
	if a.Spec.Running || a.Status.State != "Stopped" || a.Status.Operation != nil {
		t.Fatalf("static configuration reset runtime intent: %+v", a)
	}
	jobs := new(batchv1.JobList)
	if err := r.List(context.Background(), jobs); err != nil {
		t.Fatal(err)
	}
	if len(jobs.Items) != 0 {
		t.Fatal("static change started native work while stopped")
	}
}
