package draftmcp

import (
	"bufio"
	"context"
	"io"
	"log/slog"
	"net/http"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/time/rate"

	"omni_money/backend/models"
)

type submitFunc = func(context.Context, string, models.TransactionRequest) error

// AcceptedReceipt confirms admission for owner review without exposing vault data.
const AcceptedReceipt = "Draft accepted for review."

// NewServer registers a constant tool definition, independent of any user's
// vault, accounts or history. The submit callback is the sole write authority.
func NewServer(submit submitFunc) *mcp.Server {
	closedWorld := false
	s := mcp.NewServer(&mcp.Implementation{Name: "omni-money-drafts", Version: "1"}, &mcp.ServerOptions{
		Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{}},
		Logger:       slog.New(slog.DiscardHandler),
	})
	s.AddTool(&mcp.Tool{
		Name: ToolName, Description: "Submit one transaction draft for private owner review. It does not post a ledger transaction.",
		InputSchema: inputSchema,
		Annotations: &mcp.ToolAnnotations{IdempotentHint: true, DestructiveHint: &closedWorld, OpenWorldHint: &closedWorld},
	}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		id, tx, err := decodeDraft(req.Params.Arguments)
		if err != nil {
			return textResult(errInput.Error(), true), nil
		}
		if submit == nil || submit(ctx, id, tx) != nil {
			return textResult("Draft submission was not confirmed.", true), nil
		}
		return textResult(AcceptedReceipt, false), nil
	})
	s.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			switch method {
			case "initialize", "notifications/initialized", "ping", "server/discover", "tools/list", "tools/call":
				return next(ctx, method, req)
			default:
				return nil, &jsonrpc.Error{Code: jsonrpc.CodeMethodNotFound, Message: "Method not available."}
			}
		}
	})
	return s
}

func textResult(text string, failed bool) *mcp.CallToolResult {
	return &mcp.CallToolResult{IsError: failed, Content: []mcp.Content{&mcp.TextContent{Text: text}}}
}

// NewHandler is a stateless Streamable HTTP endpoint. Mount exactly once,
// behind HTTPS, strict Origin/Host checks and bearer validation middleware.
// Caller identity is carried by the originating request context, never by a
// tool argument, account label, browser cookie, or MCP session identifier.
func NewHandler(submit submitFunc) http.Handler {
	server := NewServer(submit)
	h := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{
		Stateless: true, JSONResponse: true, MaxRequestBodyBytes: MaxMessageBytes,
		PropagateRequestCancellation: true, Logger: slog.New(slog.DiscardHandler),
	})
	limiter := rate.NewLimiter(4, 32)
	inFlight := make(chan struct{}, 4)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			http.Error(w, "Method not allowed.", http.StatusMethodNotAllowed)
			return
		}
		if len(r.Header.Values("Cookie")) != 0 || r.URL.RawQuery != "" || r.URL.ForceQuery {
			http.Error(w, "Cookies and query parameters are not accepted.", http.StatusBadRequest)
			return
		}
		if !limiter.Allow() {
			w.Header().Set("Retry-After", "1")
			http.Error(w, "Too many requests.", http.StatusTooManyRequests)
			return
		}
		select {
		case inFlight <- struct{}{}:
			defer func() { <-inFlight }()
		default:
			http.Error(w, "Too many concurrent requests.", http.StatusTooManyRequests)
			return
		}
		if r.ContentLength > MaxMessageBytes {
			http.Error(w, "Request too large.", http.StatusRequestEntityTooLarge)
			return
		}
		// One request per POST. In particular, legacy JSON-RPC batches must
		// not fan out many simultaneous writes under one admission decision.
		r.Body = http.MaxBytesReader(w, r.Body, MaxMessageBytes)
		reader := bufio.NewReader(r.Body)
		for {
			b, err := reader.ReadByte()
			if err != nil || (b != '{' && b != ' ' && b != '\r' && b != '\n' && b != '\t') {
				http.Error(w, "Expected one JSON-RPC object.", http.StatusBadRequest)
				return
			}
			if b == '{' {
				_ = reader.UnreadByte()
				break
			}
		}
		r.Body = struct {
			io.Reader
			io.Closer
		}{reader, r.Body}
		h.ServeHTTP(w, r)
	})
}
