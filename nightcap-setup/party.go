package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

// Watch parties: a small relay keeps friends' TVs in step (no video goes through it). The tool runs
// one next to a server, or gives its files for another machine, and shows its connection code: the
// owner pastes that on the server's owner page (the server keeps it; the tool never writes the
// server's database). The relay's image, and the code's form, are the server team's
// (nightcap-server/API.md, "The server's relay: set on the owner's page").

const (
	partyImage = "docker.io/chiragdahiya3/nightcap-party:1.0.1" // (a relay made with an older one is offered "Update it")
	partyPort  = 8787                                           // the relay's own port (its image's default is 8080: it's told this one)
	codePrefix = "nightcap-relay:v1:"
	partyName  = "Home relay"
)

var (
	relayIDRule = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	keyIDRule   = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	labelRule   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	schemeRule  = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)(.*)$`)
	hostRule    = regexp.MustCompile(`^(\[[^\]]*\]|[^:\[\]]*)(?::([0-9]{1,5}))?$`)
	homeNets    = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16"), netip.MustParsePrefix("fd00::/8")}
	localNames = map[string]bool{"localhost": true, "local": true, "lan": true, "home": true, "internal": true, "intranet": true,
		"localdomain": true, "corp": true, "private": true, "arpa": true, "invalid": true, "test": true, "example": true, "onion": true}
)

// relayAddress is a relay's address in the server's one form, and whether it's a home network one
// (http), by the server's own rules (party.py address()); an error says why it isn't allowed.
func relayAddress(text string) (string, bool, error) {
	text = strings.TrimSpace(text)
	for _, r := range text {
		if r > 127 {
			return "", false, errors.New("write a name with other letters in its xn-- form")
		}
	}
	m := schemeRule.FindStringSubmatch(text)
	if m == nil {
		return "", false, errors.New("an address starts with https://, like https://party.example.com")
	}
	scheme, where, rest := strings.ToLower(m[1]), m[2], m[3]
	switch {
	case scheme != "https" && scheme != "http":
		return "", false, errors.New("an address starts with https:// (or http:// for a home network address)")
	case strings.Contains(where, "@"):
		return "", false, errors.New("no user name or password in the address")
	case rest != "" && rest != "/":
		return "", false, errors.New("just the address: nothing after it (no path, ? or #)")
	case strings.ContainsAny(where, " \t\r\n\v\f\\%"):
		return "", false, errors.New("no spaces, \\ or % in the address")
	}
	hm := hostRule.FindStringSubmatch(where)
	if hm == nil || hm[1] == "" {
		return "", false, errors.New("that isn't an address")
	}
	host, port := hm[1], 0
	if hm[2] != "" {
		port, _ = strconv.Atoi(hm[2])
		if port < 1 || port > 65535 {
			return "", false, errors.New("a port is 1 to 65535")
		}
	}
	if (scheme == "https" && port == 443) || (scheme == "http" && port == 80) {
		port = 0
	}
	ip, isIP, err := relayIP(host)
	if err != nil {
		return "", false, err
	}
	home := false
	if scheme == "https" {
		if isIP {
			return "", false, errors.New("https needs the relay's name, not a number address")
		}
		if host, err = publicName(host); err != nil {
			return "", false, err
		}
	} else {
		inHome := false
		for _, n := range homeNets {
			if isIP && n.Addr().Is4() == ip.Is4() && n.Contains(ip) {
				inHome = true
			}
		}
		if !inHome {
			return "", false, errors.New("http is only for a home network address (like http://192.168.1.10:8787); use https otherwise")
		}
		host, home = ip.String(), true
		if ip.Is6() {
			host = "[" + host + "]"
		}
	}
	out := scheme + "://" + host
	if port != 0 {
		out += ":" + strconv.Itoa(port)
	}
	return out, home, nil
}

// relayIP is the IP address [host] is written as (the usual forms only), or false for a name.
func relayIP(host string) (netip.Addr, bool, error) {
	if strings.HasPrefix(host, "[") {
		ip, err := netip.ParseAddr(strings.Trim(host, "[]"))
		if err != nil || !ip.Is6() || ip.Zone() != "" {
			return netip.Addr{}, false, errors.New("that isn't an IPv6 address")
		}
		if ip.Is4In6() {
			return netip.Addr{}, false, errors.New("write an IPv4 address as four numbers (192.168.1.10)")
		}
		return ip, true, nil
	}
	if strings.Trim(host, "0123456789.") == "" {
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.Is4() {
			return netip.Addr{}, false, errors.New("that isn't an IP address (four numbers 0 to 255)")
		}
		return ip, true, nil
	}
	return netip.Addr{}, false, nil
}

func publicName(host string) (string, error) {
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	labels := strings.Split(name, ".")
	bad := errors.New("that isn't a relay's name (like party.example.com)")
	if len(name) > 253 || len(labels) < 2 {
		return "", bad
	}
	for _, l := range labels {
		if !labelRule.MatchString(l) {
			return "", bad
		}
	}
	last := labels[len(labels)-1]
	if !regexp.MustCompile(`^[a-z][a-z0-9-]*$`).MatchString(last) {
		return "", bad
	}
	if localNames[last] {
		return "", errors.New("that name isn't on the internet: use a public name, or http with a home network address")
	}
	return name, nil
}

// partyRelay is a relay's identity: the server's key in it, and where it's reached.
type partyRelay struct {
	URL     string `json:"url"`
	RelayID string `json:"relayId"`
	KeyID   string `json:"keyId"`
	Secret  string `json:"secret"`
	Name    string `json:"name,omitempty"`
}

// newPartyRelay makes a relay's ids and key: a random relay id, the server's slug as its key id, and
// a secret of 32 random bytes.
func newPartyRelay(slug, name string) partyRelay {
	const chars = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	id := make([]byte, 24)
	for i := range id {
		n, _ := rand.Int(rand.Reader, big.NewInt(int64(len(chars))))
		id[i] = chars[n.Int64()]
	}
	key := pluginID(slug) // (letters, digits and dashes; at most 20)
	if key == "" {
		key = "server"
	}
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	return partyRelay{RelayID: string(id), KeyID: key, Secret: base64.RawURLEncoding.EncodeToString(secret), Name: name}
}

// code is the relay's connection code, to paste on the owner page.
func (r partyRelay) code() string {
	data, _ := json.Marshal(r)
	return codePrefix + base64.RawURLEncoding.EncodeToString(data)
}
