// Package draftauth authorizes MCP clients to submit drafts to one consenting
// owner's already-open vault. It has no account store or vault lookup API.
package draftauth

import (
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"strings"
)

const Scope = "drafts:submit"

// Only pre-registered public OAuth clients are accepted. No request can cause
// a metadata fetch, choose an unregistered callback, or construct an issuer.
type Client struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Redirect string `json:"redirect_uri"`
}

type Config struct {
	Origin      string
	OwnerOrigin string
	clients     map[string]Client
}

func ParseConfig(origin, ownerOrigin, clientsJSON string) (*Config, error) {
	if origin == "" && ownerOrigin == "" && clientsJSON == "" {
		return nil, nil
	}
	server, human := httpsOrigin(origin), httpsOrigin(ownerOrigin)
	if server == nil || human == nil || strings.EqualFold(server.Hostname(), human.Hostname()) {
		return nil, errors.New("MCP needs two distinct canonical HTTPS hostnames for the machine and owner origins")
	}
	cfg := &Config{Origin: origin, OwnerOrigin: ownerOrigin, clients: map[string]Client{}}
	if clientsJSON == "" {
		return cfg, nil
	}
	var clients []Client
	if len(clientsJSON) > 32768 || json.Unmarshal([]byte(clientsJSON), &clients) != nil || len(clients) > 64 {
		return nil, errors.New("invalid MCP OAuth client registry")
	}
	for _, c := range clients {
		if len(c.ID) == 0 || len(c.ID) > 128 || !validLabel(c.Name) || !validRedirect(c.Redirect) {
			return nil, errors.New("invalid MCP OAuth client")
		}
		if _, exists := cfg.clients[c.ID]; exists {
			return nil, errors.New("duplicate MCP OAuth client")
		}
		cfg.clients[c.ID] = c
	}
	return cfg, nil
}

func httpsOrigin(s string) *url.URL {
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || s != "https://"+strings.ToLower(u.Host) ||
		strings.HasSuffix(u.Hostname(), ".") || strings.ContainsAny(u.Host, "%\\*") {
		return nil
	}
	return u
}

func validRedirect(s string) bool {
	u, err := url.Parse(s)
	if err != nil || len(s) > 2048 || u.User != nil || u.Hostname() == "" || u.Fragment != "" ||
		strings.ContainsAny(s, "#\\\r\n") || strings.ContainsAny(u.Host, "*%") {
		return false
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil || q.Has("state") || q.Has("code") || q.Has("iss") || q.Has("error") {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && (u.Hostname() == "localhost" || net.ParseIP(u.Hostname()).IsLoopback()))
}
