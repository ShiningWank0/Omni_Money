package draftauth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"omni_money/backend/models"
)

type testVault struct {
	active bool
	calls  int
}

func (v *testVault) Active() bool { return v.active }
func (v *testVault) Submit(context.Context, string, string, models.TransactionRequest) error {
	v.calls++
	return nil
}

func testConfig(t *testing.T) *Config {
	t.Helper()
	cfg, err := ParseConfig("https://mcp.example", "https://ledger.example", `[{"id":"desktop","name":"Desktop","redirect_uri":"http://127.0.0.1:10999/callback"}]`)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestNoDirectoryAndGrantRevocation(t *testing.T) {
	a := New(testConfig(t))
	vault := &testVault{active: true}
	c, token, err := a.Issue("alice", "receipts", time.Now().Add(time.Hour), vault)
	if err != nil {
		t.Fatal(err)
	}
	h := a.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Fatal("token passed to protocol layer")
		}
		if err := a.Submit(r.Context(), "test", models.TransactionRequest{}); err != nil {
			t.Fatal(err)
		}
		w.WriteHeader(202)
	}), func(*http.Request) bool { return true })
	for _, path := range []string{"/api/admin/users", "/api/auth/status", "/api/auth/passkeys/login/begin", "/api/mcp/drafts", "/users/alice", "/users/unknown", "/mcp/alice", "/mcp/unknown"} {
		req := httptest.NewRequest("GET", path, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != 404 || w.Body.Len() != 0 {
			t.Fatalf("%s: %d", path, w.Code)
		}
	}
	ctx, ok := a.authenticated(context.Background(), token)
	if !ok {
		t.Fatal("valid grant rejected")
	}
	if a.Revoke("bob", c.ID) || len(a.List("bob")) != 0 {
		t.Fatal("cross-owner access")
	}
	req := httptest.NewRequest("POST", "/mcp", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if vault.calls != 1 || w.Code != 202 {
		t.Fatal("submit failed")
	}
	if !a.Revoke("alice", c.ID) || a.Submit(ctx, "retry", models.TransactionRequest{}) == nil {
		t.Fatal("revocation failed")
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 401 || vault.calls != 1 {
		t.Fatal("revoked grant still accepted")
	}
}

func TestOAuthPKCEAndConsent(t *testing.T) {
	a := New(testConfig(t))
	vault := &testVault{active: true}
	v := strings.Repeat("v", 64)
	d := sha256.Sum256([]byte(v))
	client := a.Config.clients["desktop"]
	query := url.Values{"client_id": {client.ID}, "redirect_uri": {client.Redirect}, "response_type": {"code"}, "resource": {a.Config.Origin + "/mcp"}, "code_challenge_method": {"S256"}, "code_challenge": {base64.RawURLEncoding.EncodeToString(d[:])}, "state": {"opaque"}}
	h := a.Handler(http.NotFoundHandler(), func(*http.Request) bool { return true })
	for _, k := range []string{"username", "vault_id", "login_hint"} {
		query.Set(k, "alice")
		if _, err := a.authorize(query); err == nil {
			t.Fatalf("accepted %s", k)
		}
		query.Del(k)
	}
	req := httptest.NewRequest("GET", "/oauth/authorize?"+query.Encode(), nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	location, err := url.Parse(w.Header().Get("Location"))
	if err != nil || w.Code != 303 || location.Host != "ledger.example" {
		t.Fatal("authorize failed")
	}
	handle := location.Query().Get("mcp_authorize")
	if c, ok := a.Preview(handle); !ok || c != client {
		t.Fatal("no consent preview")
	}
	callback, err := a.Consent(handle, "alice", "bot", time.Now().Add(time.Hour), vault)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.Consent(handle, "bob", "bot", time.Now().Add(time.Hour), vault); err == nil {
		t.Fatal("reused consent")
	}
	cb, _ := url.Parse(callback)
	if cb.Host != "127.0.0.1:10999" || cb.Query().Get("state") != "opaque" {
		t.Fatal("invalid callback")
	}
	form := url.Values{"grant_type": {"authorization_code"}, "code": {cb.Query().Get("code")}, "client_id": {client.ID}, "redirect_uri": {client.Redirect}, "resource": {a.Config.Origin + "/mcp"}, "code_verifier": {strings.Repeat("w", 64)}}
	if _, _, err := a.exchange(form); err == nil {
		t.Fatal("bad PKCE accepted")
	}
	form.Set("code_verifier", v)
	for k, bad := range map[string]string{"client_id": "other", "redirect_uri": "https://other.example", "resource": a.Config.OwnerOrigin} {
		orig := form.Get(k)
		form.Set(k, bad)
		if _, _, err := a.exchange(form); err == nil {
			t.Fatalf("bad %s", k)
		}
		form.Set(k, orig)
	}
	req = httptest.NewRequest("POST", "/oauth/token", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	var body struct {
		Token string `json:"access_token"`
		Scope string `json:"scope"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &body) != nil || body.Scope != Scope {
		t.Fatal("exchange failed")
	}
	if _, ok := a.authenticated(context.Background(), body.Token); !ok {
		t.Fatal("invalid token")
	}
	if _, _, err := a.exchange(form); err == nil {
		t.Fatal("reused code")
	}
	vault.active = false
	if _, ok := a.authenticated(context.Background(), body.Token); ok {
		t.Fatal("session expired")
	}
}
