package api

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"net/http"
	"strings"
	"time"

	"omni_money/backend/core"
	"omni_money/backend/draftauth"
	"omni_money/backend/draftimage"
	"omni_money/backend/draftmcp"
	"omni_money/backend/middleware"
	"omni_money/backend/models"
)

// Route by exact, operator-configured origin BEFORE the browser router or its
// auth/public exceptions. No machine path, including malformed paths and
// admin or login endpoints, can fall through to an account lookup.
func splitDraftOrigins(d ServerDependencies, browser http.Handler) http.Handler {
	a := d.Drafts
	limiter := middleware.NewRateLimiter()
	machine := a.Handler(draftmcp.NewHandler(func(ctx context.Context, requestID string, req models.TransactionRequest) error {
		images, err := draftimage.Sanitize(ctx, req.Images)
		if err != nil {
			return err
		}
		req.Images = images
		return a.Submit(ctx, requestID, req)
	}), func(r *http.Request) (string, bool) {
		source := middleware.ClientIPFromRequest(r)
		ok, _, _ := limiter.Allow(source+"|mcp", 120, time.Now())
		return source, ok
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := middleware.RequestProto(r) + "://" + strings.ToLower(r.Host)
		switch origin {
		case a.Config.Origin:
			machine.ServeHTTP(w, r)
		case a.Config.OwnerOrigin:
			browser.ServeHTTP(w, r)
		default:
			// Preserve the deployment's private container health check, which
			// uses a loopback Host. Nothing else defaults to the human site.
			peer, _, _ := net.SplitHostPort(r.RemoteAddr)
			localHost, _, _ := net.SplitHostPort(r.Host)
			if r.URL.Path == "/healthz" && r.Method == http.MethodGet && net.ParseIP(peer).IsLoopback() && localHost == "127.0.0.1" {
				browser.ServeHTTP(w, r)
				return
			}
			http.NotFound(w, r)
		}
	})
}

func registerMCPReview(mux *http.ServeMux, d ServerDependencies) {
	a := d.Drafts
	mux.HandleFunc("GET /api/mcp/connections", func(w http.ResponseWriter, r *http.Request) {
		s, ok := middleware.SessionFromContext(r.Context())
		if !ok {
			writeAuthRequired(w)
			return
		}
		jsonResponse(w, map[string]any{"connections": a.List(s.UserID)}, 200)
	})
	grantHandler := func(oauth bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			var input struct {
				Label          string `json:"label"`
				ExpectedUserID string `json:"expected_user_id"`
				Challenge      string `json:"challenge,omitempty"`
			}
			if !decodeStrictServerJSON(w, r, &input) {
				return
			}
			s, ok := middleware.SessionFromContext(r.Context())
			if !ok {
				writeAuthRequired(w)
				return
			}
			// This assertion is sent only by the human confirmation screen. It
			// detects an account switch; it never selects an owner or vault.
			if s.UserID == "" || input.ExpectedUserID != s.UserID {
				jsonError(w, "表示中の保管庫が変わりました。接続を確認し直してください", http.StatusForbidden)
				return
			}
			target, err := d.Sessions.BindDraftSubmission(r.Context(), d.Control)
			if err != nil {
				jsonError(w, "接続を許可できません", 403)
				return
			}
			if oauth {
				callback, err := a.Consent(input.Challenge, s.UserID, input.Label, s.ExpiresAt, target)
				if err != nil {
					jsonError(w, "接続を許可できません", 400)
					return
				}
				auditCredentialMutation("mcp_connection_authorized", middleware.ClientIPFromRequest(r), s.UserID, s.UserID)
				jsonResponse(w, map[string]string{"redirect_uri": callback}, 200)
			} else {
				if input.Challenge != "" {
					jsonError(w, "接続を発行できません", 400)
					return
				}
				connection, token, err := a.Issue(s.UserID, input.Label, s.ExpiresAt, target)
				if err != nil {
					jsonError(w, "接続を発行できません", 400)
					return
				}
				auditCredentialMutation("mcp_connection_created", middleware.ClientIPFromRequest(r), s.UserID, s.UserID)
				jsonResponse(w, struct {
					draftauth.Connection
					Token string `json:"token"`
				}{connection, token}, 201)
			}
		}
	}
	mux.HandleFunc("POST /api/mcp/connections", grantHandler(false))
	mux.HandleFunc("POST /api/mcp/consent/approve", grantHandler(true))
	type challengeRequest struct {
		Challenge string `json:"challenge"`
	}
	mux.HandleFunc("POST /api/mcp/consent/deny", func(w http.ResponseWriter, r *http.Request) {
		var input challengeRequest
		if !decodeStrictServerJSON(w, r, &input) {
			return
		}
		callback, err := a.Deny(input.Challenge)
		if err != nil {
			jsonError(w, "承認要求が見つかりません", 404)
			return
		}
		jsonResponse(w, map[string]string{"redirect_uri": callback}, 200)
	})
	mux.HandleFunc("POST /api/mcp/consent/preview", func(w http.ResponseWriter, r *http.Request) {
		var input challengeRequest
		if !decodeStrictServerJSON(w, r, &input) {
			return
		}
		client, ok := a.Preview(input.Challenge)
		if !ok {
			jsonError(w, "承認要求が見つかりません", 404)
			return
		}
		jsonResponse(w, map[string]string{"client_name": client.Name, "redirect_uri": client.Redirect}, 200)
	})
	mux.HandleFunc("DELETE /api/mcp/connections/{id}", func(w http.ResponseWriter, r *http.Request) {
		s, ok := middleware.SessionFromContext(r.Context())
		if !ok {
			writeAuthRequired(w)
			return
		}
		if !a.Revoke(s.UserID, r.PathValue("id")) {
			jsonError(w, "接続が見つかりません", 404)
			return
		}
		auditCredentialMutation("mcp_connection_revoked", middleware.ClientIPFromRequest(r), s.UserID, s.UserID)
		jsonResponse(w, map[string]bool{"success": true}, 200)
	})
	mux.HandleFunc("GET /api/mcp/drafts", func(w http.ResponseWriter, r *http.Request) {
		s, ok := financialService(w, r)
		if !ok {
			return
		}
		drafts, err := s.ListMCPDrafts(r.Context())
		if err != nil {
			draftReviewError(w, err)
			return
		}
		jsonResponse(w, map[string]any{"drafts": drafts}, 200)
	})
	mux.HandleFunc("GET /api/mcp/drafts/{id}", func(w http.ResponseWriter, r *http.Request) {
		s, ok := financialService(w, r)
		if !ok {
			return
		}
		draft, err := s.GetMCPDraft(r.Context(), r.PathValue("id"))
		if err != nil {
			draftReviewError(w, err)
			return
		}
		jsonResponse(w, draft, 200)
	})
	mux.HandleFunc("DELETE /api/mcp/drafts/{id}", func(w http.ResponseWriter, r *http.Request) {
		s, ok := financialService(w, r)
		if !ok {
			return
		}
		if err := s.DiscardMCPDraft(r.Context(), r.PathValue("id")); err != nil {
			draftReviewError(w, err)
			return
		}
		jsonResponse(w, map[string]bool{"success": true}, 200)
	})
	mux.HandleFunc("POST /api/mcp/drafts/{id}/approve", func(w http.ResponseWriter, r *http.Request) {
		s, ok := financialService(w, r)
		if !ok {
			return
		}
		var input *struct {
			Transaction *models.TransactionRequest `json:"transaction"`
		}
		if !decodeStrictServerJSON(w, r, &input) {
			return
		}
		if input == nil {
			jsonError(w, "保存内容を確認してください", 400)
			return
		}
		saved, err := s.PromoteMCPDraft(r.Context(), r.PathValue("id"), input.Transaction)
		if err != nil {
			draftReviewError(w, err)
			return
		}
		jsonResponse(w, map[string]any{"success": true, "transaction": saved}, 200)
	})
}

func draftReviewError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, sql.ErrNoRows):
		jsonError(w, "未確定の下書きが見つかりません", 404)
	case errors.Is(err, core.ErrMCPDraftInvalid):
		jsonError(w, "下書きの入力を確認してください", 400)
	default:
		writeFinancialError(w, err, http.StatusBadRequest)
	}
}
