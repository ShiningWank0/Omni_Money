package draftauth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"strings"
	"testing"
	"time"

	"omni_money/backend/models"
)

type testVault struct {
	active bool
	calls  int
}

type pendingWrite struct{ entered, finish chan struct{} }

func (*pendingWrite) Active() bool { return true }
func (p *pendingWrite) Submit(ctx context.Context, _, _ string, _ models.TransactionRequest) error {
	close(p.entered)
	select {
	case <-p.finish:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestRevocationClosesAdmissionAndWaitsForPendingWrite(t *testing.T) {
	a := New(testConfig(t))
	dest := &pendingWrite{make(chan struct{}), make(chan struct{})}
	c, token, err := a.Issue("alice", "device", time.Now().Add(time.Hour), dest)
	if err != nil {
		t.Fatal(err)
	}
	ctx, ok := a.authenticated(context.Background(), token)
	if !ok {
		t.Fatal("missing grant")
	}
	saved := make(chan error, 1)
	go func() { saved <- a.Submit(ctx, "one", models.TransactionRequest{}) }()
	<-dest.entered
	revoked := make(chan bool, 1)
	go func() { revoked <- a.Revoke("alice", c.ID) }()
	deadline := time.Now().Add(time.Second)
	for !ctx.Value(key{}).(*grant).revoked.Load() {
		if time.Now().After(deadline) {
			t.Fatal("grant did not close admission")
		}
		runtime.Gosched()
	}
	_, stillActive := a.authenticated(context.Background(), token)
	select {
	case <-revoked:
		t.Fatal("returned before admitted write finished")
	default:
	}
	close(dest.finish)
	if stillActive || <-saved != nil || !<-revoked {
		t.Fatal("revocation failed")
	}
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

func testConsentHandle(t *testing.T, u *url.URL) string {
	t.Helper()
	fragment, err := url.ParseQuery(u.Fragment)
	id := fragment.Get("mcp_authorize")
	if err != nil || len(id) != 43 || u.RequestURI() != "/" || len(fragment) != 1 {
		t.Fatal("expected a fragment-only consent handle")
	}
	return id
}

func TestFlowCapacityIsSharedFairlyAndReclaimed(t *testing.T) {
	a := New(testConfig(t))
	now := time.Now()
	a.now = func() time.Time { return now }
	client := a.Config.clients["desktop"]
	query := url.Values{"response_type": {"code"}, "client_id": {client.ID}, "redirect_uri": {client.Redirect}, "resource": {a.Config.Origin + "/mcp"}, "code_challenge_method": {"S256"}, "code_challenge": {strings.Repeat("A", 43)}}
	const source = "192.0.2.1"
	// Construct bounded state directly; no network traffic or load test.
	for i := range maxFlowsPerSource {
		a.flows[sha256.Sum256([]byte{byte(i)})] = &flow{source: source, expires: now.Add(time.Minute)}
	}
	if _, err := a.authorize(query, source); err != errFlowLimit {
		t.Fatal("expected per-source backpressure")
	}
	link, err := a.authorize(query, "192.0.2.2")
	if err != nil {
		t.Fatal("independent source denied", err)
	}
	u, _ := url.Parse(link)
	id := testConsentHandle(t, u)
	if _, err = a.Deny(id); err != nil {
		t.Fatal(err)
	}
	if len(a.flows) != maxFlowsPerSource {
		t.Fatal("denial retained capacity")
	}
	now = now.Add(time.Minute)
	if _, err = a.authorize(query, source); err != nil || len(a.flows) != 1 {
		t.Fatal("expiry did not restore capacity")
	}
	for i := range maxFlowsPerSource {
		a.flows[sha256.Sum256([]byte{byte(i)})] = &flow{source: "2001:db8::/64", expires: now.Add(time.Minute)}
	}
	if _, err = a.authorize(query, "2001:db8::123"); err != errFlowLimit {
		t.Fatal("IPv6 subnet capacity not enforced")
	}
}

func TestOnlyOneRequestPerGrant(t *testing.T) {
	a := New(testConfig(t))
	issue := func(owner string) string {
		t.Helper()
		_, token, err := a.Issue(owner, "device", time.Now().Add(time.Hour), &testVault{active: true})
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	alice, bob := issue("alice"), issue("bob")
	entered, release := make(chan struct{}), make(chan struct{})
	handler := a.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Context().Value(key{}).(*grant).owner == "alice" {
			select {
			case <-entered:
			default:
				close(entered)
				<-release
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}), func(*http.Request) (string, bool) { return "192.0.2.1", true })
	call := func(token string) int {
		r := httptest.NewRequest("POST", "/mcp", nil)
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w.Code
	}
	done := make(chan int, 1)
	go func() { done <- call(alice) }()
	<-entered
	concurrent, independent := call(alice), call(bob)
	close(release)
	if <-done != 204 || concurrent != 429 || independent != 204 || call(alice) != 204 {
		t.Fatal("grant admission was not isolated or released")
	}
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
	}), func(*http.Request) (string, bool) { return "192.0.2.1", true })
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
	h := a.Handler(http.NotFoundHandler(), func(*http.Request) (string, bool) { return "192.0.2.1", true })
	for _, k := range []string{"username", "vault_id", "login_hint"} {
		query.Set(k, "alice")
		link, err := a.authorize(query, "192.0.2.1")
		if err != nil || strings.Contains(link, "alice") {
			t.Fatalf("OAuth hint changed authorization target: %s", k)
		}
		u, _ := url.Parse(link)
		id := testConsentHandle(t, u)
		denied, err := a.Deny(id)
		redirect, _ := url.Parse(denied)
		if err != nil || redirect.Host != "127.0.0.1:10999" || redirect.Query().Get("error") != "access_denied" || redirect.Query().Get("state") != "opaque" || redirect.Query().Has("code") {
			t.Fatal("unsafe denial")
		}
		if _, ok := a.Preview(id); ok {
			t.Fatal("denial did not consume consent")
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
	handle := testConsentHandle(t, location)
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
	form.Del("redirect_uri")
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
	if _, ok := a.authenticated(context.Background(), body.Token); ok {
		t.Fatal("replayed code did not revoke first token")
	}
}
