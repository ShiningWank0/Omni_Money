package draftauth

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
)

func reply(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// Handler is the entire machine origin. It does not fall back to the owner
// router, even for unknown routes, static files, or authenticated cookies.
func (a *Authority) Handler(mcp http.Handler, admitSource func(*http.Request) (string, bool)) http.Handler {
	origin := a.Config.Origin
	resource := origin + "/mcp"
	metadata := origin + "/.well-known/oauth-protected-resource/mcp"
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		source, allowed := admitSource(r)
		if !allowed {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		if vals := r.Header.Values("Origin"); len(vals) > 1 || len(vals) == 1 && vals[0] != origin {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.URL.RawPath != "" || (r.URL.RawQuery != "" && r.URL.Path != "/oauth/authorize") {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource":
			if r.Method != http.MethodGet {
				w.WriteHeader(405)
				return
			}
			reply(w, 200, map[string]any{"resource": resource, "authorization_servers": []string{origin}, "scopes_supported": []string{Scope}, "bearer_methods_supported": []string{"header"}})
		case "/.well-known/oauth-authorization-server":
			if r.Method != http.MethodGet {
				w.WriteHeader(405)
				return
			}
			reply(w, 200, map[string]any{"issuer": origin, "authorization_endpoint": origin + "/oauth/authorize", "token_endpoint": origin + "/oauth/token", "response_types_supported": []string{"code"}, "code_challenge_methods_supported": []string{"S256"}, "token_endpoint_auth_methods_supported": []string{"none"}, "grant_types_supported": []string{"authorization_code"}, "scopes_supported": []string{Scope}, "authorization_response_iss_parameter_supported": true})
		case "/oauth/authorize":
			if r.Method != http.MethodGet {
				w.WriteHeader(405)
				return
			}
			if len(r.URL.RawQuery) > 8192 {
				w.WriteHeader(400)
				return
			}
			q, err := url.ParseQuery(r.URL.RawQuery)
			if err != nil {
				w.WriteHeader(400)
				return
			}
			redirect, err := a.authorize(q, source)
			if err == errFlowLimit {
				w.Header().Set("Retry-After", "60")
				reply(w, http.StatusTooManyRequests, map[string]string{"error": "temporarily_unavailable"})
				return
			}
			if err != nil {
				reply(w, 400, map[string]string{"error": "invalid_request"})
				return
			}
			// Location is composed solely from the configured human origin and
			// a locally generated handle, never from a client-controlled URL.
			w.Header().Set("Location", redirect)
			w.WriteHeader(http.StatusSeeOther)
		case "/oauth/token":
			if r.Method != http.MethodPost {
				w.WriteHeader(405)
				return
			}
			mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || mt != "application/x-www-form-urlencoded" || len(r.Header.Values("Authorization")) != 0 {
				w.WriteHeader(400)
				return
			}
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8192))
			if err != nil {
				w.WriteHeader(400)
				return
			}
			v, err := url.ParseQuery(string(body))
			clear(body)
			if err != nil {
				w.WriteHeader(400)
				return
			}
			token, ttl, err := a.exchange(v)
			if err != nil {
				reply(w, 400, map[string]string{"error": "invalid_grant"})
				return
			}
			reply(w, 200, map[string]any{"token_type": "Bearer", "access_token": token, "expires_in": ttl, "scope": Scope})
		case "/mcp":
			values := r.Header.Values("Authorization")
			if len(values) == 1 && len(r.Header.Values("Cookie")) == 0 {
				scheme, token, ok := strings.Cut(values[0], " ")
				if ok && strings.EqualFold(scheme, "Bearer") {
					if ctx, valid := a.authenticated(r.Context(), token); valid {
						g := ctx.Value(key{}).(*grant)
						if !g.quota.Allow() || !g.serving.CompareAndSwap(false, true) {
							w.Header().Set("Retry-After", "2")
							w.WriteHeader(http.StatusTooManyRequests)
							return
						}
						// Reserve before the transport reads the body or claims a
						// global slot. Different connections remain independent.
						defer g.serving.Store(false)
						r = r.Clone(ctx)
						r.Header.Del("Authorization")
						mcp.ServeHTTP(w, r)
						return
					}
				}
			}
			w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+metadata+`", scope="`+Scope+`"`)
			w.WriteHeader(http.StatusUnauthorized)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
}
