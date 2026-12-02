package draftauth

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

const (
	maxOAuthFlows     = 512
	maxFlowsPerSource = 16
)

var errFlowLimit = errors.New("authorization temporarily busy")

type flow struct {
	client           Client
	source           string // derived from the trusted proxy boundary, not OAuth input
	state, challenge string
	expires          time.Time
	grantID          string // set only on an exchanged, owner-approved consent request
	used             bool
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

// OAuth extensions are ignored; no unknown value can select an identity.
func unambiguous(v url.Values, keys ...string) bool {
	for _, k := range keys {
		if len(v[k]) > 1 {
			return false
		}
	}
	return true
}

func (a *Authority) authorize(q url.Values, source string) (string, error) {
	client, ok := a.Config.clients[q.Get("client_id")]
	challenge, err := base64.RawURLEncoding.Strict().DecodeString(q.Get("code_challenge"))
	if !ok || !unambiguous(q, "response_type", "client_id", "redirect_uri", "scope", "resource", "state", "code_challenge", "code_challenge_method") ||
		q.Get("response_type") != "code" || q.Get("redirect_uri") != client.Redirect ||
		q.Get("resource") != a.Config.Origin+"/mcp" || (q.Has("scope") && q.Get("scope") != Scope) ||
		q.Get("code_challenge_method") != "S256" || err != nil || len(challenge) != 32 || len(q.Get("code_challenge")) != 43 || len(q.Get("state")) > 1024 {
		return "", ErrDenied
	}
	// Rotating an IPv6 interface address on one subnet must not multiply
	// the unauthenticated allocation budget.
	if ip, err := netip.ParseAddr(source); err == nil && ip.Unmap().Is6() {
		source = netip.PrefixFrom(ip, 64).Masked().String()
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	// Only expire short-lived OAuth state on this public path. Never touch
	// grant or session records as a side effect of an unauthenticated probe.
	now := a.now()
	sourceFlows := 0
	for id, f := range a.flows {
		if !now.Before(f.expires) {
			delete(a.flows, id)
		} else if f.source == source {
			sourceFlows++
		}
	}
	// Include unexpired code/replay records as well as pending consents.
	// There is no separate (potentially unbounded) map of source addresses.
	if sourceFlows >= maxFlowsPerSource || len(a.flows) >= maxOAuthFlows {
		return "", errFlowLimit
	}
	id := secret()
	a.flows[sha256.Sum256([]byte(id))] = &flow{client: client, source: source, state: q.Get("state"), challenge: q.Get("code_challenge"), expires: now.Add(5 * time.Minute)}
	return a.Config.OwnerOrigin + "/#mcp_authorize=" + id, nil
}

func (a *Authority) pendingLocked(id string) *flow {
	f := a.flows[sha256.Sum256([]byte(id))]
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
	delete(a.flows, sha256.Sum256([]byte(id)))
	f.grantID = g.ID
	f.expires = a.now().Add(time.Minute)
	code := secret()
	a.flows[sha256.Sum256([]byte(code))] = f
	return a.callback(f, "code", code), nil
}

func (a *Authority) Deny(id string) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	f := a.pendingLocked(id)
	if f == nil {
		return "", ErrDenied
	}
	delete(a.flows, sha256.Sum256([]byte(id)))
	return a.callback(f, "error", "access_denied"), nil
}

func (a *Authority) callback(f *flow, key, value string) string {
	callback, _ := url.Parse(f.client.Redirect)
	q := callback.Query()
	q.Set(key, value)
	q.Set("iss", a.Config.Origin)
	if f.state != "" {
		q.Set("state", f.state)
	}
	callback.RawQuery = q.Encode()
	return callback.String()
}

func (a *Authority) exchange(v url.Values) (string, int64, error) {
	if !unambiguous(v, "grant_type", "client_id", "redirect_uri", "resource", "code", "code_verifier") || v.Get("grant_type") != "authorization_code" ||
		v.Get("resource") != a.Config.Origin+"/mcp" || !validPKCE(v.Get("code_verifier")) {
		return "", 0, ErrDenied
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	code := v.Get("code")
	f := a.flows[sha256.Sum256([]byte(code))]
	if f == nil || f.grantID == "" || !a.now().Before(f.expires) {
		return "", 0, ErrDenied
	}
	digest := sha256.Sum256([]byte(v.Get("code_verifier")))
	computed := base64.RawURLEncoding.EncodeToString(digest[:])
	if f.client.ID != v.Get("client_id") || (v.Has("redirect_uri") && f.client.Redirect != v.Get("redirect_uri")) || subtle.ConstantTimeCompare([]byte(computed), []byte(f.challenge)) != 1 {
		return "", 0, ErrDenied
	}
	g := a.grants[f.grantID]
	if g == nil || !a.now().Before(g.Expires) || !g.target.Active() {
		return "", 0, ErrDenied
	}
	if f.used {
		a.removeLocked(g)
		return "", 0, ErrDenied
	}
	f.used = true
	return a.mintLocked(g), int64(g.Expires.Sub(a.now()).Seconds()), nil
}
