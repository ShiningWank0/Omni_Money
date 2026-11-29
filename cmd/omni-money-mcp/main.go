// Command omni-money-mcp provides a standard MCP stdio server backed by one
// configured HTTPS Omni Money draft endpoint. Stdout is exclusively JSON-RPC.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"omni_money/backend/draftmcp"
	"omni_money/backend/fileprivacy"
	"omni_money/backend/models"
)

const configEnv = "OMNI_MONEY_MCP_CONFIG"

type config struct {
	Endpoint    string `json:"endpoint"`
	AccessToken string `json:"access_token"`
}

var bearerSyntax = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)

func readConfig(path string) (config, error) {
	var cfg config
	if !filepath.IsAbs(path) {
		return cfg, errors.New(configEnv + " must be an absolute private config file path")
	}
	const maxBytes = 16 << 10
	dir, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return cfg, errors.New("cannot open config directory")
	}
	defer dir.Close()
	name := filepath.Base(path)
	before, err := dir.Lstat(name)
	if err != nil || !before.Mode().IsRegular() || before.Size() > maxBytes {
		return cfg, errors.New("config must be a private regular file")
	}
	f, err := dir.Open(name)
	if err != nil {
		return cfg, errors.New("cannot open config")
	}
	defer f.Close()
	after, err := f.Stat()
	if err != nil || !os.SameFile(before, after) || fileprivacy.ValidatePrivateFile(f) != nil || !fileprivacy.IsPrivate(f, after) {
		return cfg, errors.New("config must be owned by the current user and private (0600 on Unix)")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || len(data) > maxBytes {
		return cfg, errors.New("cannot read config")
	}
	defer clear(data)
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(&cfg) != nil || dec.Decode(new(any)) != io.EOF {
		return config{}, errors.New("invalid config JSON")
	}
	target, err := url.Parse(cfg.Endpoint)
	if err != nil || target.Scheme != "https" || target.Hostname() == "" || target.User != nil ||
		strings.ContainsAny(target.Host, "%\\*") || strings.Contains(cfg.Endpoint, "#") ||
		target.RawQuery != "" || target.ForceQuery || target.String() != cfg.Endpoint {
		return config{}, errors.New("config endpoint must be an HTTPS URL without user info, query or fragment")
	}
	if len(cfg.AccessToken) > 8192 || !bearerSyntax.MatchString(cfg.AccessToken) {
		return config{}, errors.New("invalid bearer in private config")
	}
	return cfg, nil
}

type bearerTransport struct {
	base http.RoundTripper
	cfg  config
}

func (t bearerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method != http.MethodPost || r.URL.String() != t.cfg.Endpoint || (r.Host != "" && r.Host != r.URL.Host) {
		return nil, errors.New("request outside configured MCP endpoint")
	}
	req := r.Clone(r.Context())
	req.Header.Del("Cookie")
	req.Header.Set("Authorization", "Bearer "+t.cfg.AccessToken)
	resp, err := t.base.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	// The remote service returns only bounded protocol metadata or receipts.
	resp.Body = http.MaxBytesReader(nil, resp.Body, 64<<10)
	return resp, nil
}

func run(ctx context.Context, local mcp.Transport, cfg config, base http.RoundTripper) error {
	httpClient := &http.Client{
		Transport: bearerTransport{base, cfg}, Timeout: 30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "omni-money-stdio-relay", Version: "1"}, nil)
	remote, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint: cfg.Endpoint, HTTPClient: httpClient, DisableStandaloneSSE: true, MaxRetries: -1, MaxEventSize: 64 << 10,
	}, nil)
	if err != nil {
		return errors.New("cannot connect to the configured MCP endpoint; check endpoint and bearer validity")
	}
	defer remote.Close()
	server := draftmcp.NewServer(func(ctx context.Context, id string, tx models.TransactionRequest) error {
		args := struct {
			RequestID string                           `json:"request_id"`
			Account   string                           `json:"account"`
			Date      string                           `json:"date"`
			Time      string                           `json:"time"`
			Item      string                           `json:"item"`
			Type      string                           `json:"type"`
			Amount    int64                            `json:"amount"`
			Memo      string                           `json:"memo"`
			Images    []models.TransactionImageRequest `json:"images,omitempty"`
		}{
			RequestID: id, Account: tx.Account, Date: tx.Date, Time: tx.Time,
			Item: tx.Item, Type: tx.Type, Amount: tx.Amount, Memo: tx.Memo, Images: tx.Images,
		}
		result, err := remote.CallTool(ctx, &mcp.CallToolParams{Name: draftmcp.ToolName, Arguments: args})
		if err == nil && result != nil && !result.IsError && len(result.Content) == 1 {
			if receipt, ok := result.Content[0].(*mcp.TextContent); ok && receipt.Text == draftmcp.AcceptedReceipt {
				return nil
			}
		}
		return errors.New("draft not confirmed")
	})
	if err := server.Run(ctx, local); err != nil && ctx.Err() == nil {
		return errors.New("stdio session ended unexpectedly")
	}
	return nil
}

func main() {
	if len(os.Args) != 1 {
		fmt.Fprintln(os.Stderr, "omni-money-mcp takes no arguments; set "+configEnv)
		os.Exit(2)
	}
	cfg, err := readConfig(os.Getenv(configEnv))
	if err == nil {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		base := http.DefaultTransport.(*http.Transport).Clone()
		base.Proxy = nil
		err = run(ctx, &mcp.StdioTransport{MaxLineLength: draftmcp.MaxMessageBytes}, cfg, base)
		base.CloseIdleConnections()
		stop()
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
