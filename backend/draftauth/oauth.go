package draftauth

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"net/url"
	"strings"
	"time"
)

type flow struct {
	client           Client
	state, challenge string
	expires          time.Time
	grantID          string // set only on an exchanged, owner-approved consent request
}

func validPKCE(s string) bool {
	if len(s) < 43 || len(s) > 128 {
		return false
	}
	for _, c := range s {
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.ContainsRune("-._~", c)) {
			return false
		}
	}
	return true
}

func only(v url.Values, keys ...string) bool {
	for k, values := range v {
		found := false
		for _, allowed := range keys {
			if k == allowed {
				found = true
				break
			}
		}
		if !found || len(values) != 1 {
			return false
		}
	}
	return true
}

func (a *Authority) authorize(q url.Values) (string, error) {
	client, ok := a.Config.clients[q.Get("client_id")]
	challenge, err := base64.RawURLEncoding.Strict().DecodeString(q.Get("code_challenge"))
	if !ok || !only(q, "response_type", "client_id", "redirect_uri", "scope", "resource", "state", "code_challenge", "code_challenge_method") ||
		q.Get("response_type") != "code" || q.Get("redirect_uri") != client.Redirect ||
		q.Get("resource") != a.Config.Origin+"/mcp" || (q.Has("scope") && q.Get("scope") != Scope) ||
		q.Get("code_challenge_method") != "S256" || err != nil || len(challenge) != 32 || len(q.Get("code_challenge")) != 43 || len(q.Get("state")) > 1024 {
		return "", ErrDenied
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	// Only expire short-lived OAuth state on this public path. Never touch
	// grant or session records as a side effect of an unauthenticated probe.
	now := a.now()
	for id, f := range a.flows {
		if !now.Before(f.expires) {
			delete(a.flows, id)
		}
	}
	if len(a.flows) >= 512 {
		return "", ErrDenied
	}
	id := secret()
	a.flows[id] = &flow{client: client, state: q.Get("state"), challenge: q.Get("code_challenge"), expires: now.Add(5 * time.Minute)}
	return a.Config.OwnerOrigin + "/?mcp_authorize=" + id, nil
}

func (a *Authority) pendingLocked(id string) *flow {
	f := a.flows[id]
	if f == nil || f.grantID != "" || !a.now().Before(f.expires) {
		return nil
	}
	return f
}

func (a *Authority) Preview(id string) (Client, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	f := a.pendingLocked(id)
	if f == nil {
		return Client{}, false
	}
	return f.client, true
}

func (a *Authority) Consent(id, owner, label string, expires time.Time, target Destination) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	f := a.pendingLocked(id)
	if f == nil {
		return "", ErrDenied
	}
	// OAuth access is short lived and never outlives the human session.
	if ceiling := a.now().Add(time.Hour); expires.After(ceiling) {
		expires = ceiling
	}
	g, err := a.createLocked(owner, label, expires, target)
	if err != nil {
		return "", err
	}
	delete(a.flows, id)
	f.grantID = g.ID
	f.expires = a.now().Add(time.Minute)
	code := secret()
	a.flows[code] = f
	callback, _ := url.Parse(f.client.Redirect)
	q := callback.Query()
	q.Set("code", code)
	q.Set("iss", a.Config.Origin)
	if f.state != "" {
		q.Set("state", f.state)
	}
	callback.RawQuery = q.Encode()
	return callback.String(), nil
}

func (a *Authority) exchange(v url.Values) (string, int64, error) {
	if !only(v, "grant_type", "client_id", "redirect_uri", "resource", "code", "code_verifier") || v.Get("grant_type") != "authorization_code" ||
		v.Get("resource") != a.Config.Origin+"/mcp" || !validPKCE(v.Get("code_verifier")) {
		return "", 0, ErrDenied
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	code := v.Get("code")
	f := a.flows[code]
	if f == nil || f.grantID == "" || !a.now().Before(f.expires) {
		return "", 0, ErrDenied
	}
	digest := sha256.Sum256([]byte(v.Get("code_verifier")))
	computed := base64.RawURLEncoding.EncodeToString(digest[:])
	if f.client.ID != v.Get("client_id") || f.client.Redirect != v.Get("redirect_uri") || subtle.ConstantTimeCompare([]byte(computed), []byte(f.challenge)) != 1 {
		return "", 0, ErrDenied
	}
	delete(a.flows, code)
	g := a.grants[f.grantID]
	if g == nil || !a.now().Before(g.Expires) || !g.target.Active() {
		return "", 0, ErrDenied
	}
	return a.mintLocked(g), int64(g.Expires.Sub(a.now()).Seconds()), nil
}
