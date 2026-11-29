package native

import (
	"context"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// Serve admits each new nginx process; the controller owns established withdrawal.
func Serve(ctx context.Context) error {
	guard, err := newAdmission("serve")
	if err != nil {
		return err
	}
	return serve(ctx, guard)
}

func serve(ctx context.Context, guard *admission) error {
	if err := guard.check(ctx); err != nil {
		return err
	}
	defer guard.client.CloseIdleConnections()
	cmd := exec.CommandContext(ctx, "nginx", "-g", "daemon off;")
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	// nginx's master drains its workers on SIGQUIT; bound an unresponsive child.
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGQUIT) }
	cmd.WaitDelay = 20 * time.Second
	err := cmd.Run()
	if cause := context.Cause(ctx); cause != nil {
		return cause
	}
	return err
}
