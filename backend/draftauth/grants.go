package draftauth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/time/rate"

	"omni_money/backend/models"
)

var ErrDenied = errors.New("draft connection unavailable")

type Destination interface {
	Active() bool
	Submit(context.Context, string, string, models.TransactionRequest) error
}

type Connection struct {
	ID      string    `json:"id"`
	Label   string    `json:"label"`
	Expires time.Time `json:"expires_at"`
}

type grant struct {
	Connection
	owner  string
	target Destination
	hash   [sha256.Size]byte
	quota  *rate.Limiter
}

// Authority state is deliberately volatile, like the owner's vault session.
// Only hashes of access tokens are retained. No refresh token or DEK exists.
type Authority struct {
	Config *Config
	mu     sync.Mutex
	grants map[string]*grant
	tokens map[[sha256.Size]byte]*grant
	flows  map[string]*flow
	now    func() time.Time
}

func New(cfg *Config) *Authority {
	return &Authority{Config: cfg, grants: make(map[string]*grant), tokens: make(map[[32]byte]*grant), flows: make(map[string]*flow), now: time.Now}
}

func secret() string {
	var data [32]byte
	rand.Read(data[:])
	return base64.RawURLEncoding.EncodeToString(data[:])
}

func validLabel(s string) bool {
	return strings.TrimSpace(s) != "" && len(s) <= 120 && utf8.ValidString(s) && strings.IndexFunc(s, func(r rune) bool {
		return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	}) < 0
}

func (a *Authority) removeLocked(g *grant) {
	delete(a.grants, g.ID)
	delete(a.tokens, g.hash)
}

func (a *Authority) cleanLocked() {
	now := a.now()
	for id, f := range a.flows {
		if !now.Before(f.expires) {
			delete(a.flows, id)
		}
	}
	for _, g := range a.grants {
		if !now.Before(g.Expires) || !g.target.Active() {
			a.removeLocked(g)
		}
	}
}

func (a *Authority) createLocked(owner, label string, expires time.Time, target Destination) (*grant, error) {
	a.cleanLocked()
	if owner == "" || !validLabel(label) || target == nil || !target.Active() || !a.now().Before(expires) || len(a.grants) >= 4096 {
		return nil, ErrDenied
	}
	count := 0
	for _, g := range a.grants {
		if g.owner == owner {
			count++
		}
	}
	if count >= 16 {
		return nil, ErrDenied
	}
	g := &grant{
		Connection: Connection{ID: secret(), Label: strings.TrimSpace(label), Expires: expires.UTC()},
		owner:      owner, target: target, quota: rate.NewLimiter(rate.Every(2*time.Second), 12),
	}
	a.grants[g.ID] = g
	return g, nil
}

func (a *Authority) mintLocked(g *grant) string {
	token := "omd_" + secret()
	g.hash = sha256.Sum256([]byte(token))
	a.tokens[g.hash] = g
	return token
}

func (a *Authority) Issue(owner, label string, expires time.Time, target Destination) (Connection, string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	g, err := a.createLocked(owner, label, expires, target)
	if err != nil {
		return Connection{}, "", err
	}
	return g.Connection, a.mintLocked(g), nil
}

func (a *Authority) List(owner string) []Connection {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.cleanLocked()
	out := []Connection{}
	for _, g := range a.grants {
		if g.owner == owner {
			out = append(out, g.Connection)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Label < out[j].Label || out[i].Label == out[j].Label && out[i].ID < out[j].ID
	})
	return out
}

func (a *Authority) Revoke(owner, id string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	g := a.grants[id]
	if g == nil || g.owner != owner {
		return false
	}
	a.removeLocked(g)
	return true
}

type key struct{}

func (a *Authority) authenticated(ctx context.Context, token string) (context.Context, bool) {
	if len(token) != 47 || !strings.HasPrefix(token, "omd_") {
		return ctx, false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	g := a.tokens[sha256.Sum256([]byte(token))]
	if g == nil || !a.now().Before(g.Expires) || !g.target.Active() {
		return ctx, false
	}
	return context.WithValue(ctx, key{}, g), true
}

// Called after validation and image sanitization. Re-check the exact grant at
// admission so revocation during a slow upload cannot authorize a later write.
func (a *Authority) Submit(ctx context.Context, requestID string, req models.TransactionRequest) error {
	g, _ := ctx.Value(key{}).(*grant)
	a.mu.Lock()
	ok := g != nil && a.grants[g.ID] == g && a.now().Before(g.Expires)
	a.mu.Unlock()
	if !ok {
		return ErrDenied
	}
	return g.target.Submit(ctx, g.ID, requestID, req)
}
