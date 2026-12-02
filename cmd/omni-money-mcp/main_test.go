package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"omni_money/backend/draftauth"
	"omni_money/backend/draftmcp"
	"omni_money/backend/fileprivacy"
	"omni_money/backend/models"
)

func writePrivateConfig(t *testing.T, body string) string {
	t.Helper()
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	const name = "config.json"
	f, err := fileprivacy.CreateExclusive(root, dir, name)
	if err != nil {
		t.Fatal(err)
	}
	_, writeErr := f.WriteString(body)
	if err := errors.Join(writeErr, f.Close()); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, name)
}

func TestPrivateConfig(t *testing.T) {
	valid := config{Endpoint: "https://money.test/mcp", AccessToken: "test-bearer"}
	body, err := json.Marshal(valid)
	if err != nil {
		t.Fatal(err)
	}
	path := writePrivateConfig(t, string(body))
	if got, err := readConfig(path); err != nil || got != valid {
		t.Fatalf("valid config rejected: %v", err)
	}
	for _, bad := range []string{
		strings.Replace(string(body), "https://", "http://", 1),
		strings.Replace(string(body), "https://", "https://user@", 1),
		strings.Replace(string(body), "/mcp", "/mcp?token=value", 1),
		strings.Replace(string(body), "/mcp", "/mcp#", 1),
		strings.Replace(string(body), "test-bearer", `bearer\r\n`, 1),
		strings.TrimSuffix(string(body), "}") + `,"proxy":"https://other.test"}`,
		string(body) + " {}",
	} {
		if _, err := readConfig(writePrivateConfig(t, bad)); err == nil {
			t.Errorf("accepted invalid test config: %s", bad)
		}
	}
	if _, err := readConfig(filepath.Base(path)); err == nil {
		t.Fatal("relative path was accepted")
	}
	if runtime.GOOS != "windows" {
		link := filepath.Join(filepath.Dir(path), "link.json")
		if err := os.Symlink(path, link); err != nil {
			t.Fatal(err)
		}
		if _, err := readConfig(link); err == nil {
			t.Fatal("symbolic link was accepted")
		}
		if err := os.Chmod(path, 0644); err != nil {
			t.Fatal(err)
		}
		if _, err := readConfig(path); err == nil {
			t.Fatal("config readable by other users was accepted")
		}
	}
}

// This subprocess exercises the command entry point and real stdin/stdout.
// Its only override is the trust root for the fixture HTTPS listener.
func TestRelayProcess(t *testing.T) {
	cert := os.Getenv("OMNI_TEST_RELAY_CA")
	if cert == "" {
		return
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(cert)) {
		os.Exit(3)
	}
	base := http.DefaultTransport.(*http.Transport).Clone()
	base.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
	http.DefaultTransport = base
	os.Args = os.Args[:1]
	main()
	os.Exit(0)
}

func relayProcess(t *testing.T, upstream *httptest.Server, bearer string) *exec.Cmd {
	t.Helper()
	path := writePrivateConfig(t, fmt.Sprintf(`{"endpoint":%q,"access_token":%q}`, upstream.URL+"/mcp", bearer))
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, executable, "-test.run=^TestRelayProcess$") // #nosec G204 -- relaunches the test binary.
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: upstream.Certificate().Raw})
	cmd.Env = append(cmd.Environ(), configEnv+"="+path, "OMNI_TEST_RELAY_CA="+string(cert))
	return cmd
}

type draftDestination func(context.Context, string, string, models.TransactionRequest) error

func (draftDestination) Active() bool { return true }

func (submit draftDestination) Submit(ctx context.Context, connection, id string, tx models.TransactionRequest) error {
	return submit(ctx, connection, id, tx)
}

func TestStdioRelay(t *testing.T) {
	const (
		requestID = "234cda94-f9e1-4b11-8b29-eac7eb99ea91"
		owner     = "private-owner@example.test"
	)
	var upstreamRequests, deliveries atomic.Int32
	var token string
	var handler http.Handler
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamRequests.Add(1)
		if r.Method != http.MethodPost || r.URL.RequestURI() != "/mcp" ||
			r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("Cookie") != "" ||
			r.Header.Get("Mcp-Session-Id") != "" {
			t.Error("unexpected upstream request")
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(upstream.Close)
	authority := draftauth.New(&draftauth.Config{Origin: "https://" + upstream.Listener.Addr().String()})
	var connection draftauth.Connection
	target := draftDestination(func(_ context.Context, connectionID, id string, tx models.TransactionRequest) error {
		n := deliveries.Add(1)
		if connectionID != connection.ID || id != requestID || tx.Account != "cash" || tx.Amount != 890 ||
			tx.Memo != "test" || len(tx.Images) != 1 || tx.Images[0].Filename != "receipt.png" || tx.Images[0].Data != "AA==" {
			t.Error("upstream submission did not preserve the authorized destination and draft")
		}
		if n == 2 {
			return errors.New("private downstream failure: " + owner + " " + token)
		}
		return nil
	})
	var err error
	connection, token, err = authority.Issue(owner, "relay test", time.Now().Add(time.Minute), target)
	if err != nil {
		t.Fatal(err)
	}
	handler = authority.Handler(draftmcp.NewHandler(authority.Submit), func(*http.Request) (string, bool) { return "192.0.2.1", true })
	upstream.StartTLS()
	cmd := relayProcess(t, upstream, token)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	reader := bufio.NewReader(stdout)
	send := func(frame string) {
		t.Helper()
		if _, err := fmt.Fprintln(stdin, frame); err != nil {
			t.Fatal(err)
		}
	}
	call := func(id int, method, params string) string {
		t.Helper()
		send(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":%q,"params":%s}`, id, method, params))
		line, err := reader.ReadString('\n')
		var envelope struct {
			Version string `json:"jsonrpc"`
			ID      int    `json:"id"`
		}
		if err != nil || json.Unmarshal([]byte(line), &envelope) != nil || envelope.Version != "2.0" || envelope.ID != id {
			t.Fatalf("invalid or missing JSON-RPC response for %s: %v", method, err)
		}
		for _, private := range []string{token, owner, connection.ID, upstream.URL, requestID} {
			if strings.Contains(line, private) {
				t.Fatalf("%s response disclosed private data", method)
			}
		}
		return line
	}

	// Raw JSON-RPC client: no local Go MCP SDK client or in-memory transport.
	init := call(1, "initialize", `{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"raw-stdio-client","version":"1"}}`)
	if !strings.Contains(init, `"protocolVersion":"2025-11-25"`) || !strings.Contains(init, `"capabilities":{"tools":{}}`) {
		t.Fatal("unexpected local MCP initialization")
	}
	send(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	startupRequests := upstreamRequests.Load()
	list := call(2, "tools/list", `{}`)
	if !strings.Contains(list, `"name":"submit_transaction_draft"`) || strings.Count(list, `"inputSchema"`) != 1 {
		t.Fatal("unexpected local tool list")
	}
	for i, method := range []string{"resources/list", "prompts/list", "logging/setLevel"} {
		if !strings.Contains(call(3+i, method, `{}`), `"code":-32601`) {
			t.Fatalf("unexpectedly exposed %s", method)
		}
	}
	tool := func(id int, name, args string) string {
		return call(id, "tools/call", fmt.Sprintf(`{"name":%q,"arguments":%s}`, name, args))
	}
	args := `{"request_id":"` + requestID + `","account":"cash","date":"2026-11-26","item":"groceries","type":"expense","amount":890,"memo":"test","images":[{"filename":"receipt.png","data":"AA=="}]}`
	unsafe := strings.TrimSuffix(args, "}") + `,"delete_image_ids":[1]}`
	if !strings.Contains(tool(6, draftmcp.ToolName, unsafe), "Invalid draft arguments.") ||
		!strings.Contains(tool(7, "read_transactions", `{}`), `"error"`) ||
		upstreamRequests.Load() != startupRequests {
		t.Fatal("unexpected arguments, discovery, or capabilities reached the HTTPS endpoint")
	}
	if !strings.Contains(tool(8, draftmcp.ToolName, args), draftmcp.AcceptedReceipt) || deliveries.Load() != 1 {
		t.Fatal("authorized draft was not confirmed")
	}
	if got := tool(9, draftmcp.ToolName, args); !strings.Contains(got, `"isError":true`) ||
		!strings.Contains(got, "Draft submission was not confirmed.") || deliveries.Load() != 2 {
		t.Fatal("downstream failure was not handled as an opaque failure")
	}
	if !authority.Revoke(owner, connection.ID) {
		t.Fatal("could not revoke the grant")
	}
	if got := tool(10, draftmcp.ToolName, args); !strings.Contains(got, `"isError":true`) ||
		!strings.Contains(got, "Draft submission was not confirmed.") || deliveries.Load() != 2 ||
		upstreamRequests.Load() != startupRequests+3 {
		t.Fatal("revoked grant allowed a submission or caused unexpected traffic")
	}
	if err := stdin.Close(); err != nil {
		t.Fatal(err)
	}
	if extra, err := io.ReadAll(reader); err != nil || len(extra) != 0 {
		t.Fatal("unexpected output after EOF")
	}
	if err := cmd.Wait(); err != nil || stderr.Len() != 0 {
		t.Fatalf("relay ended with an error or unexpected diagnostics: %v", err)
	}
}

func TestRelayRejectsRedirect(t *testing.T) {
	const bearer = "redirect-test-bearer"
	var redirected atomic.Bool
	destination := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected.Store(true)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(destination.Close)
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL+"/mcp", http.StatusTemporaryRedirect)
	}))
	t.Cleanup(upstream.Close)
	cmd := relayProcess(t, upstream, bearer)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.Output()
	if err == nil || redirected.Load() || len(stdout) != 0 ||
		!strings.Contains(stderr.String(), "cannot connect to the configured MCP endpoint") ||
		strings.Contains(stderr.String(), bearer) || strings.Contains(stderr.String(), destination.URL) {
		t.Fatal("redirect was followed or exposed upstream details")
	}
}
