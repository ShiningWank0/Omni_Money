package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"omni_money/backend/control"
	"omni_money/backend/draftauth"
	"omni_money/backend/middleware"
	"omni_money/backend/models"
	"omni_money/backend/vault"
)

// Any invocation is a test failure, including a lookup which would return the
// same status for two different candidate identities.
type noDirectory struct{ ServerControlStore }

type draftReceiver struct {
	calls int
	item  string
}

func (*draftReceiver) Active() bool { return true }
func (d *draftReceiver) Submit(_ context.Context, _, _ string, tx models.TransactionRequest) error {
	d.calls++
	d.item = tx.Item
	return nil
}

func mcpTestConfig(t *testing.T) *draftauth.Authority {
	t.Helper()
	t.Setenv("ALLOWED_HOSTS", "money.example.test,mcp.example.test")
	t.Setenv("TRUSTED_PROXIES", "")
	t.Setenv("FORCE_HTTPS", "false")
	t.Setenv("HTTPS_REDIRECT_HOST", "")
	cfg, err := draftauth.ParseConfig("https://mcp.example.test", "https://money.example.test", `[{"id":"scanner","name":"Scanner","redirect_uri":"https://client.example/return"}]`)
	if err != nil {
		t.Fatal(err)
	}
	return draftauth.New(cfg)
}

const draftArguments = `{"request_id":"7616712d-b63e-4dfa-9fa2-707b6b3c0d9a","account":"cash","date":"2026-10-04","item":"tea","type":"expense","amount":100}`

func machineCall(handler http.Handler, token, args string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "https://mcp.example.test/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"submit_transaction_draft","arguments":`+args+`}}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("MCP-Protocol-Version", "2025-11-25")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	return w
}

func TestMCPOriginHasNoAccountDirectory(t *testing.T) {
	a := mcpTestConfig(t)
	sm := middleware.NewSessionManager(time.Hour)
	t.Cleanup(sm.Close)
	handler, err := NewServerRouter(ServerDependencies{Accounts: &fakeServerAccounts{}, Sessions: sm, Control: noDirectory{}, Drafts: a})
	if err != nil {
		t.Fatal(err)
	}
	sink := &draftReceiver{}
	for _, host := range []string{"127.0.0.1:4000", "unknown.example.test", "mcp.example.test"} {
		req := httptest.NewRequest("GET", "https://"+host+"/healthz", nil)
		req.RemoteAddr = "192.0.2.1:1234"
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 404 {
			t.Fatalf("unexpected health exposure for %s: %d", host, w.Code)
		}
	}
	_, token, err := a.Issue("alice", "device", time.Now().Add(time.Hour), sink)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/admin/users", "/api/auth/status", "/api/accounts", "/api/mcp/connections", "/api/mcp/drafts", "/api/duplicate_review", "/api/duplicate_review/keep", "/api/auth/passkeys/login/begin", "/", "/.git/HEAD"} {
		req := httptest.NewRequest("GET", "https://mcp.example.test"+path, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		req.AddCookie(&http.Cookie{Name: middleware.SecureSessionCookieName, Value: strings.Repeat("0", 64)})
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 404 || w.Body.Len() != 0 {
			t.Fatalf("machine origin served %s: %d", path, w.Code)
		}
	}
	aReply := machineCall(handler, token, strings.TrimSuffix(draftArguments, "}")+`,"username":"alice"}`)
	bReply := machineCall(handler, token, strings.TrimSuffix(draftArguments, "}")+`,"username":"unknown"}`)
	if aReply.Code != bReply.Code || aReply.Body.String() != bReply.Body.String() || sink.calls != 0 {
		t.Fatal("candidate username affected dispatch or response")
	}
	w := machineCall(handler, token, draftArguments)
	if w.Code != 200 || sink.calls != 1 || sink.item != "tea" || strings.Contains(w.Body.String(), "tea") {
		t.Fatalf("legitimate submission failed: %d %s", w.Code, w.Body.String())
	}
}

func TestMCPEncryptedOwnerReview(t *testing.T) {
	a := mcpTestConfig(t)
	vm, err := vault.NewManager(filepath.Join(t.TempDir(), "vaults"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := vm.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	sm := middleware.NewSessionManager(time.Hour)
	t.Cleanup(sm.Close)
	users := &serverCSVControlStore{users: map[string]control.UserSummary{}}
	login := func(suffix string, key byte) *middleware.Session {
		user := control.UserSummary{ID: "user_" + suffix, Email: suffix + "@example.test", Role: control.RoleUser, State: control.UserActive}
		users.users[user.ID] = user
		root := acquireServerCSVVault(t, vm, user.ID, "vault_"+suffix, key)
		s, err := sm.CreateVaultSession(user, root)
		if err != nil {
			root.Release()
			t.Fatal(err)
		}
		return s
	}
	owner := login("01HZX7CYK3XPSJ0HE8P2RQ7V4M", 0x31)
	other := login("01HZX7CYK3XPSJ0HE8P2RQ7V4N", 0x41)
	h, err := NewServerRouter(ServerDependencies{Accounts: &fakeServerAccounts{}, Sessions: sm, Control: users, Drafts: a})
	if err != nil {
		t.Fatal(err)
	}
	ownerCall := func(s *middleware.Session, method, path, body string, want int) string {
		t.Helper()
		w := serveServerCSVRequest(t, h, s, method, path, []byte(body))
		if w.Code != want {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	ownerCall(owner, "POST", "/api/mcp/connections", `{"label":"receipts","expected_user_id":"`+other.UserID+`"}`, 403)
	startConsent := func() string {
		t.Helper()
		q := url.Values{"response_type": {"code"}, "client_id": {"scanner"}, "redirect_uri": {"https://client.example/return"}, "resource": {"https://mcp.example.test/mcp"}, "code_challenge_method": {"S256"}, "code_challenge": {strings.Repeat("A", 43)}}
		r := httptest.NewRequest("GET", "https://mcp.example.test/oauth/authorize?"+q.Encode(), nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		dest, err := url.Parse(w.Header().Get("Location"))
		if w.Code != 303 || err != nil || dest.RequestURI() != "/" {
			t.Fatal("expected private consent redirect")
		}
		values, err := url.ParseQuery(dest.Fragment)
		id := values.Get("mcp_authorize")
		if err != nil || len(id) != 43 {
			t.Fatal("consent intent missing")
		}
		return id
	}
	const consentPath = "/api/mcp/consent/"
	id := startConsent()
	challenge := `{"challenge":"` + id + `"}`
	ownerCall(owner, "GET", consentPath+id, "", 404)
	if !strings.Contains(ownerCall(owner, "POST", consentPath+"preview", challenge, 200), "Scanner") {
		t.Fatal("missing preview")
	}
	approve := `{"label":"scanner","expected_user_id":"` + owner.UserID + `","challenge":"` + id + `"}`
	ownerCall(other, "POST", consentPath+"approve", approve, 403)
	if !strings.Contains(ownerCall(owner, "POST", consentPath+"approve", approve, 200), "code=") {
		t.Fatal("did not grant authorization code")
	}
	ownerCall(owner, "POST", consentPath+"approve", approve, 400)
	id = startConsent()
	if !strings.Contains(ownerCall(owner, "POST", consentPath+"deny", `{"challenge":"`+id+`"}`, 200), "access_denied") {
		t.Fatal("denial granted a code")
	}
	response := ownerCall(owner, "POST", "/api/mcp/connections", `{"label":"receipts","expected_user_id":"`+owner.UserID+`"}`, 201)
	var connection struct {
		Token string `json:"token"`
	}
	if json.Unmarshal([]byte(response), &connection) != nil || connection.Token == "" {
		t.Fatal("grant missing")
	}
	firstReceipt := machineCall(h, connection.Token, draftArguments)
	if firstReceipt.Code != 200 {
		t.Fatalf("submit: %d", firstReceipt.Code)
	}
	var pending struct {
		Drafts []models.MCPDraft `json:"drafts"`
	}
	if json.Unmarshal([]byte(ownerCall(owner, "GET", "/api/mcp/drafts", "", 200)), &pending) != nil || len(pending.Drafts) != 1 {
		t.Fatal("draft missing")
	}
	path := "/api/mcp/drafts/" + pending.Drafts[0].ID
	if strings.Contains(ownerCall(owner, "GET", "/api/transactions", "", 200), "tea") || strings.Contains(ownerCall(other, "GET", "/api/mcp/drafts", "", 200), "tea") {
		t.Fatal("draft escaped inbox")
	}
	ownerCall(other, "POST", path+"/approve", "{}", 404)
	ownerCall(owner, "POST", path+"/approve", "{}", 200)
	ownerCall(owner, "POST", path+"/approve", "{}", 404)
	if strings.Count(ownerCall(owner, "GET", "/api/transactions", "", 200), `"item":"tea"`) != 1 {
		t.Fatal("expected a single confirmed transaction")
	}
	duplicate := strings.Replace(draftArguments, "7616712d-b63e-4dfa-9fa2-707b6b3c0d9a", "7616712d-b63e-4dfa-9fa2-707b6b3c0d9b", 1)
	if w := machineCall(h, connection.Token, duplicate); w.Code != firstReceipt.Code || w.Body.String() != firstReceipt.Body.String() {
		t.Fatalf("receipt changed with matching ledger data: %d %s", w.Code, w.Body.String())
	}
	var groups []models.DuplicateReviewGroup
	if err := json.Unmarshal([]byte(ownerCall(owner, "GET", "/api/duplicate_review", "", 200)), &groups); err != nil ||
		len(groups) != 1 || len(groups[0].Candidates) != 2 || groups[0].Candidates[1].Draft == nil {
		t.Fatalf("owner did not see the matching draft: %+v %v", groups, err)
	}
	if got := ownerCall(other, "GET", "/api/duplicate_review", "", 200); strings.TrimSpace(got) != "[]" {
		t.Fatalf("duplicate candidates escaped the owner's vault: %s", got)
	}
	ownerCall(owner, "POST", "/api/auth/logout", "", 200)
	if w := machineCall(h, connection.Token, draftArguments); w.Code != 401 {
		t.Fatal("logout did not revoke access")
	}
}
