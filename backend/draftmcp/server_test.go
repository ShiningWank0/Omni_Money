package draftmcp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"omni_money/backend/models"
)

const (
	testUUID = "234cda94-f9e1-4b11-8b29-eac7eb99ea91"
	testArgs = `{"request_id":"` + testUUID + `","account":"cash","date":"2026-11-26","time":"15:23","item":"groceries","type":"expense","amount":890,"memo":"test"}`
)

type identityKey struct{}

// Raw 2025 handshake-era frames, independent of the Go client SDK.
func postRPC(t *testing.T, h http.Handler, principal string, msg string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("POST", "https://money.test/mcp", strings.NewReader(msg))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/json, text/event-stream")
	r.Header.Set("MCP-Protocol-Version", "2025-11-25")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), identityKey{}, principal)))
	return w
}

func callMsg(args string) string {
	return `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"` + ToolName + `","arguments":` + args + `}}`
}

func TestLegacyHTTPDiscoveryAndPrivacy(t *testing.T) {
	type submission struct {
		owner, id string
		tx        models.TransactionRequest
	}
	delivered := make(chan submission, 1)
	h := NewHandler(func(ctx context.Context, id string, tx models.TransactionRequest) error {
		delivered <- submission{ctx.Value(identityKey{}).(string), id, tx}
		return nil
	})
	init := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"client","version":"1"}}}`
	list := `{"jsonrpc":"2.0","id":"list","method":"tools/list","params":{}}`
	for _, msg := range []string{init, list} {
		first := postRPC(t, h, "private-owner-a", msg)
		second := postRPC(t, h, "private-owner-b", msg)
		if first.Code != 200 || first.Body.String() != second.Body.String() || first.Header().Get("Mcp-Session-Id") != "" {
			t.Fatalf("discovery differs or failed (%d %s)", first.Code, first.Body)
		}
		var response struct {
			Result struct {
				Capabilities map[string]any `json:"capabilities"`
				Tools        []mcp.Tool     `json:"tools"`
			} `json:"result"`
		}
		if err := json.Unmarshal(first.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if msg == init && (len(response.Result.Capabilities) != 1 || response.Result.Capabilities["tools"] == nil) {
			t.Fatalf("extra capabilities: %s", first.Body)
		}
		if msg == list && (len(response.Result.Tools) != 1 || response.Result.Tools[0].Name != ToolName) {
			t.Fatalf("tools: %s", first.Body)
		}
	}
	initialized := postRPC(t, h, "owner", `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	if initialized.Code != http.StatusAccepted || initialized.Body.Len() != 0 {
		t.Fatalf("initialized: %d %s", initialized.Code, initialized.Body)
	}
	for _, name := range []string{"resources/list", "prompts/list", "resources/read", "logging/setLevel", "users/list"} {
		w := postRPC(t, h, "owner", `{"jsonrpc":"2.0","id":3,"method":"`+name+`","params":{}}`)
		if !strings.Contains(w.Body.String(), `"error"`) && w.Code < 400 {
			t.Fatalf("%s was exposed: %d %s", name, w.Code, w.Body)
		}
	}
	if len(delivered) != 0 {
		t.Fatal("discovery called submit")
	}
	w := postRPC(t, h, "owner-b", callMsg(testArgs))
	select {
	case got := <-delivered:
		if got.owner != "owner-b" || got.id != testUUID || got.tx.Amount != 890 || got.tx.Memo != "test" || !strings.Contains(w.Body.String(), "accepted for review") {
			t.Fatalf("submit: %+v, response %d %s", got, w.Code, w.Body)
		}
	default:
		t.Fatalf("submit not called: %d %s", w.Code, w.Body)
	}
}

func TestRejectUnsafeInputsBeforeSubmit(t *testing.T) {
	calls := 0
	h := NewHandler(func(context.Context, string, models.TransactionRequest) error { calls++; return nil })
	for _, extra := range []string{
		`"username":"existing"`, `"username":"missing"`, `"vault_id":"private"`, `"account_id":"unknown"`, `"tags":[]`,
		`"delete_image_ids":[1]`, `"URL":"https://host/"`, `"Account":"cash"`, `"account":"cash"`, `"memo":null`,
		`"images":null`, `"images":[{"filename":"x.png","data":"AA==","url":"https://host/"}]`,
		`"images":[{"filename":"x.png","data":"N==="}]`, `"images":[{"filename":"../x.png","data":"AA=="}]`,
		`"images":[{"filename":"x.png","mime_type":"image/gif","data":"AA=="}]`,
		`"images":[{"filename":"x.webp","data":"AA=="}]`,
	} {
		args := strings.TrimSuffix(testArgs, "}") + "," + extra + "}"
		w := postRPC(t, h, "owner", callMsg(args))
		if !strings.Contains(w.Body.String(), `"isError":true`) || calls != 0 {
			t.Fatalf("accepted %s: %d %s", extra, w.Code, w.Body)
		}
	}
	for _, args := range []string{
		`{}`, `[]`, `null`, strings.Replace(testArgs, `"test"`, `null`, 1), strings.Replace(testArgs, testUUID, "123", 1),
		strings.Replace(testArgs, `890`, `-2`, 1), strings.Replace(testArgs, `"expense"`, `"transfer"`, 1),
		strings.Replace(testArgs, `2026-11-26`, `2026-11-40`, 1), strings.Replace(testArgs, `15:23`, `5:40`, 1),
		strings.Replace(testArgs, `"cash"`, `"cash\u00a0"`, 1), strings.Replace(testArgs, `"cash"`, `" 現金"`, 1),
		strings.Replace(testArgs, `"groceries"`, `"\u3000食費"`, 1), strings.Replace(testArgs, `"groceries"`, `"食費\t"`, 1),
	} {
		if _, _, err := decodeDraft(json.RawMessage(args)); err == nil {
			t.Fatalf("accepted invalid draft: %s", args)
		}
	}
}

func TestTransportBounds(t *testing.T) {
	h := NewHandler(nil)
	for _, tc := range []struct {
		method, target, body string
		cookie               bool
		code                 int
	}{
		{"GET", "/mcp", "", false, 405}, {"DELETE", "/mcp", "", false, 405},
		{"POST", "/mcp", "[]", false, 400}, {"POST", "/mcp", "{}", true, 400},
		{"POST", "/mcp?username=nobody", "{}", false, 400},
		{"POST", "/mcp?", "{}", false, 400},
		{"POST", "/mcp", "{" + strings.Repeat(" ", MaxMessageBytes), false, 413},
	} {
		r := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
		r.Header.Set("Accept", "application/json, text/event-stream")
		r.Header.Set("Content-Type", "application/json")
		r.ContentLength = -1 // exercise chunked reads, not only Content-Length
		if tc.cookie {
			r.Header.Set("Cookie", "session=browser")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Fatalf("%s %s: %d, want %d", tc.method, tc.target, w.Code, tc.code)
		}
	}
	for i := range 40 {
		w := postRPC(t, h, "p", `{"jsonrpc":"2.0","method":"ping","id":1}`)
		if w.Code == 429 {
			return
		}
		if i == 39 {
			t.Fatal("transport rate limit not applied")
		}
	}
}

func TestSDKHTTPClientAndOpaqueSubmissionErrors(t *testing.T) {
	var owner = "private-user@example.test"
	h := NewHandler(func(ctx context.Context, id string, tx models.TransactionRequest) error {
		if ctx.Value(identityKey{}) != owner || id != testUUID || tx.Account != "cash" {
			t.Error("SDK request did not reach the bound submission")
		}
		return errors.New("private database failure for " + owner)
	})
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), identityKey{}, owner)))
	}))
	defer endpoint.Close()
	client := mcp.NewClient(&mcp.Implementation{Name: "another-client", Version: "1"}, nil)
	session, err := client.Connect(t.Context(), &mcp.StreamableClientTransport{Endpoint: endpoint.URL}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	tools, err := session.ListTools(t.Context(), nil)
	if err != nil || len(tools.Tools) != 1 || tools.Tools[0].Name != ToolName {
		t.Fatalf("list: %+v, %v", tools, err)
	}
	result, err := session.CallTool(t.Context(), &mcp.CallToolParams{Name: ToolName, Arguments: json.RawMessage(testArgs)})
	if err != nil || !result.IsError || result.Content[0].(*mcp.TextContent).Text != "Draft submission was not confirmed." {
		t.Fatalf("call: %+v, %v", result, err)
	}
}
