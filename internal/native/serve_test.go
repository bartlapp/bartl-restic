package native

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

type serveFixture struct {
	guard   *admission
	phase   atomic.Int32
	started string
	quit    string
	exit    string
	cancel  context.CancelFunc
}

// The child records actual OS signals, not nginx or Kubernetes behavior.
func newServeFixture(t *testing.T, respond func(int32, http.ResponseWriter, *http.Request)) *serveFixture {
	t.Helper()
	dir := t.TempDir()
	f := &serveFixture{started: filepath.Join(dir, "started"), quit: filepath.Join(dir, "quit"), exit: filepath.Join(dir, "exit")}
	script := fmt.Sprintf("#!/bin/sh\ntrap 'echo SIGQUIT > %q; exit 0' QUIT\necho $$ >> %q\nwhile :; do if [ -f %q ]; then exit 0; fi; sleep 0.1; done\n", f.quit, f.started, f.exit)
	if err := os.WriteFile(filepath.Join(dir, "nginx"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	t.Setenv("PVC_UID", "original-pvc")
	token := filepath.Join(dir, "token")
	if err := os.WriteFile(token, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		respond(f.phase.Load(), w, r)
	}))
	t.Cleanup(server.Close)
	f.guard = &admission{client: server.Client(), url: server.URL + "/app", pvcURL: server.URL + "/pvc/", uid: "application", mode: "serve", generation: 4, tokenFile: token}
	return f
}

func startServeFixture(t *testing.T, f *serveFixture) <-chan error {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	f.cancel = cancel
	done := make(chan error, 1)
	finished := make(chan struct{})
	go func() {
		done <- serve(ctx, f.guard)
		close(finished)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-finished:
		case <-time.After(5 * time.Second):
			t.Error("endpoint child did not stop during cleanup")
		}
	})
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	deadline := time.After(5 * time.Second)
	for {
		if _, err := os.Stat(f.started); err == nil {
			return done
		}
		select {
		case err := <-done:
			t.Fatalf("endpoint exited before startup: %v", err)
		case <-deadline:
			t.Fatal("endpoint did not start")
		case <-ticker.C:
		}
	}
}

func TestServeLeavesEstablishedAuthorityToControllerAndQuitsOnCancellation(t *testing.T) {
	var observations atomic.Int32
	f := newServeFixture(t, func(phase int32, w http.ResponseWriter, r *http.Request) {
		observations.Add(1)
		if phase > 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.URL.Path == "/app" {
			json.NewEncoder(w).Encode(admittedApplication("serve"))
		} else {
			json.NewEncoder(w).Encode(admittedPVC())
		}
	})
	done := startServeFixture(t, f)
	f.phase.Store(1)
	select {
	case err := <-done:
		t.Fatalf("established endpoint stopped without controller withdrawal: %v", err)
	case <-time.After(1100 * time.Millisecond):
	}
	if got := observations.Load(); got != 2 {
		t.Fatalf("established endpoint continued admission observations: %d", got)
	}
	f.cancel()
	select {
	case err := <-done:
		if err != context.Canceled {
			t.Fatalf("endpoint exit did not report cancellation: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("endpoint kept running after cancellation")
	}
	signal, err := os.ReadFile(f.quit)
	if err != nil || string(signal) != "SIGQUIT\n" {
		t.Fatalf("graceful quit not observed: %q %v", signal, err)
	}
}

func TestServeRefusesUnavailableObservationBeforeStartingProcess(t *testing.T) {
	for _, object := range []string{"application", "PVC"} {
		t.Run(object, func(t *testing.T) {
			f := newServeFixture(t, func(_ int32, w http.ResponseWriter, r *http.Request) {
				if (r.URL.Path == "/app") == (object == "application") {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				if r.URL.Path == "/app" {
					json.NewEncoder(w).Encode(admittedApplication("serve"))
				} else {
					json.NewEncoder(w).Encode(admittedPVC())
				}
			})
			if err := serve(context.Background(), f.guard); err == nil {
				t.Fatal("new endpoint admitted without fresh positive observations")
			}
			if _, err := os.Stat(f.started); !os.IsNotExist(err) {
				t.Fatalf("endpoint started without verified admission: %v", err)
			}
		})
	}
}

func TestServeDoesNotReuseAdmissionAfterProcessEndsDuringOutage(t *testing.T) {
	f := newServeFixture(t, func(phase int32, w http.ResponseWriter, r *http.Request) {
		if phase > 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.URL.Path == "/app" {
			json.NewEncoder(w).Encode(admittedApplication("serve"))
		} else {
			json.NewEncoder(w).Encode(admittedPVC())
		}
	})
	done := startServeFixture(t, f)
	pid, err := os.ReadFile(f.started)
	if err != nil {
		t.Fatal(err)
	}
	f.phase.Store(1)
	if err := os.WriteFile(f.exit, nil, 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("normal child exit failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("endpoint did not return after child exited")
	}
	if err := serve(context.Background(), f.guard); err == nil {
		t.Fatal("new child reused admission from the ended process")
	}
	if current, err := os.ReadFile(f.started); err != nil || string(current) != string(pid) {
		t.Fatalf("endpoint restarted during outage: %q, was %q: %v", current, pid, err)
	}
}

func TestServeRefusesReplacedClaimBeforeStartingProcess(t *testing.T) {
	f := newServeFixture(t, func(_ int32, w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/app" {
			json.NewEncoder(w).Encode(admittedApplication("serve"))
			return
		}
		pvc := admittedPVC()
		pvc["metadata"].(map[string]any)["uid"] = "replacement"
		json.NewEncoder(w).Encode(pvc)
	})
	if err := serve(context.Background(), f.guard); err == nil {
		t.Fatal("replacement claim admitted")
	}
	if _, err := os.Stat(f.started); !os.IsNotExist(err) {
		t.Fatalf("endpoint process started on unverified target: %v", err)
	}
}
