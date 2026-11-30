package middleware

import (
	"context"

	"omni_money/backend/control"
	"omni_money/backend/models"
)

// DraftBinding names no destination. The server creates it from the actual
// session record during owner consent. Rotation moves that record; logout,
// expiry, restore or a new login cannot resurrect it. It owns no vault lease.
type DraftBinding struct {
	manager *SessionManager
	record  *sessionRecord
	users   CurrentUserStore
}

func (m *SessionManager) BindDraftSubmission(ctx context.Context, users CurrentUserStore) (*DraftBinding, error) {
	session, ok := SessionFromContext(ctx)
	if !ok || session.UserID == "" || users == nil {
		return nil, ErrInvalidVaultSession
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	record := m.sessions[session.ID]
	if m.closed || record == nil || record.root == nil || record.session.UserID != session.UserID ||
		m.expiredLocked(record, m.now()) || m.now().Sub(record.session.ReauthenticatedAt) > m.config.RecentAuthAge {
		return nil, ErrInvalidVaultSession
	}
	if record.draftCtx == nil {
		record.draftCtx, record.cancelDrafts = context.WithCancel(context.Background())
	}
	return &DraftBinding{manager: m, record: record, users: users}, nil
}

func (b *DraftBinding) liveLocked() bool {
	return !b.manager.closed && b.manager.sessions[b.record.session.ID] == b.record &&
		b.record.root != nil && !b.manager.expiredLocked(b.record, b.manager.now())
}

func (b *DraftBinding) Active() bool {
	b.manager.mu.Lock()
	defer b.manager.mu.Unlock()
	return b.liveLocked()
}

func (b *DraftBinding) Submit(ctx context.Context, connectionID, requestID string, req models.TransactionRequest) error {
	m := b.manager
	m.mu.Lock()
	if !b.liveLocked() {
		m.mu.Unlock()
		return ErrInvalidVaultSession
	}
	userID := b.record.session.UserID
	sessionCtx := b.record.draftCtx
	expires := b.record.session.ExpiresAt
	if idle := b.record.session.LastSeenAt.Add(m.config.IdleTimeout); idle.Before(expires) {
		expires = idle
	}
	remaining := expires.Sub(m.now())
	child, err := b.record.root.Borrow()
	m.mu.Unlock()
	if err != nil {
		return ErrInvalidVaultSession
	}
	defer child.Release()
	ctx, cancel := context.WithTimeout(ctx, remaining)
	stop := context.AfterFunc(sessionCtx, cancel)
	defer func() { stop(); cancel() }()
	// Never touch LastSeenAt: a bot must not keep its owner's vault unlocked.
	user, err := b.users.GetUser(ctx, userID)
	if err != nil || user.ID != userID || user.State != control.UserActive || child.Service() == nil {
		return ErrInvalidVaultSession
	}
	return child.Service().SubmitMCPDraft(ctx, connectionID, requestID, req)
}
