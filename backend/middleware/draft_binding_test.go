package middleware

import (
	"context"
	"testing"
	"time"

	"omni_money/backend/control"
	"omni_money/backend/models"
)

type pausedDraftOwnerCheck struct{ entered chan struct{} }

func (p pausedDraftOwnerCheck) GetUser(ctx context.Context, _ string) (control.UserSummary, error) {
	close(p.entered)
	<-ctx.Done()
	return control.UserSummary{}, ctx.Err()
}

func TestMCPLogoutCancelsAdmittedOwnerCheck(t *testing.T) {
	m := NewSessionManager(time.Hour)
	t.Cleanup(m.Close)
	user := testControlUser(testVaultSessionUserID)
	life := newFakeVaultLifecycle(t, openMiddlewareTestInstance(t), user.ID)
	s := createTestVaultSession(t, m, user, life.root())
	ctx := context.WithValue(t.Context(), sessionKey, s)
	store := pausedDraftOwnerCheck{make(chan struct{})}
	b, err := m.BindDraftSubmission(ctx, store)
	if err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)
	go func() {
		result <- b.Submit(ctx, "device", "7616712d-b63e-4dfa-9fa2-707b6b3c0d9a", models.TransactionRequest{})
	}()
	<-store.entered
	m.RevokeSession(s)
	select {
	case err := <-result:
		if err == nil || b.Active() {
			t.Fatal("revoked session admitted a draft")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("logout did not cancel the in-flight owner check")
	}
}

func TestMCPBindingDoesNotExtendOrReopenSession(t *testing.T) {
	start := time.Now()
	config := securityTestSessionConfig()
	manager, clock := newClockedSessionManager(t, config, start)
	user := testControlUser(testVaultSessionUserID)
	store := &fakeCurrentUserStore{user: user}
	root := newFakeVaultLifecycle(t, openMiddlewareTestInstance(t), user.ID)
	session := createTestVaultSession(t, manager, user, root.root())
	ctx := context.WithValue(context.Background(), sessionKey, session)
	b, err := manager.BindDraftSubmission(ctx, store)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = manager.RotateAfterReauthentication(session.ID); err != nil {
		t.Fatal(err)
	}
	*clock = start.Add(config.IdleTimeout - time.Second)
	if err = b.Submit(ctx, "test", "7616712d-b63e-4dfa-9fa2-707b6b3c0d9a", models.TransactionRequest{Item: "tea", Account: "cash", Date: "2026-10-04", Amount: 100, Type: "expense"}); err != nil {
		t.Fatal(err)
	}
	*clock = start.Add(config.IdleTimeout)
	if b.Active() {
		t.Fatal("MCP kept idle session open")
	}
	createTestVaultSession(t, manager, user, root.root())
	if b.Active() {
		t.Fatal("fresh login revived stale grant")
	}
}
