package main

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The address rules are the server's: its own cases (accept, normalise, refuse) all hold.
func TestRelayAddressGolden(t *testing.T) {
	data, err := os.ReadFile("../nightcap-server/tests/party_addresses.json")
	if err != nil {
		t.Skip("not in the repo")
	}
	var g struct {
		Accept []struct {
			URL  string
			Home bool
		}
		Normalise []struct {
			Text, URL string
			Home      bool
		}
		Refuse []struct{ Text string }
	}
	if err := json.Unmarshal(data, &g); err != nil {
		t.Fatal(err)
	}
	for _, c := range g.Accept {
		if got, home, err := relayAddress(c.URL); err != nil || got != c.URL || home != c.Home {
			t.Errorf("accept %q: %q %v %v", c.URL, got, home, err)
		}
	}
	for _, c := range g.Normalise {
		if got, home, err := relayAddress(c.Text); err != nil || got != c.URL || home != c.Home {
			t.Errorf("normalise %q: %q %v %v (want %q)", c.Text, got, home, err, c.URL)
		}
	}
	for _, c := range g.Refuse {
		if got, _, err := relayAddress(c.Text); err == nil {
			t.Errorf("refuse %q: taken as %q", c.Text, got)
		}
	}
	t.Logf("%d accepted, %d normalised, %d refused, as the server does", len(g.Accept), len(g.Normalise), len(g.Refuse))
}

// The connection code is what the server reads: its prefix, base64url without padding, the fields.
func TestConnectionCode(t *testing.T) {
	r := newPartyRelay("Home Server", partyName)
	r.URL = "http://192.168.1.20:8787"
	if !regexp.MustCompile(`^[A-Za-z0-9_-]{24}$`).MatchString(r.RelayID) || r.KeyID != "home-server" {
		t.Errorf("ids: %+v", r)
	}
	if b, err := base64.RawURLEncoding.DecodeString(r.Secret); err != nil || len(b) != 32 {
		t.Errorf("secret: %d bytes, %v", len(b), err)
	}
	code := r.code()
	raw, ok := strings.CutPrefix(code, "nightcap-relay:v1:")
	if !ok || strings.Contains(raw, "=") || len(raw)%4 == 1 || len(raw) > 4096 {
		t.Fatalf("code: %s", code)
	}
	// (Read the server's way: whitespace dropped, padding added back.)
	wrapped := code[:50] + "\n   " + code[50:120] + " \n" + code[120:]
	text := strings.Join(strings.Fields(wrapped), "")
	raw = strings.TrimPrefix(text, "nightcap-relay:v1:")
	data, err := base64.URLEncoding.DecodeString(raw + strings.Repeat("=", (4-len(raw)%4)%4))
	if err != nil {
		t.Fatal(err)
	}
	var o map[string]any
	if json.Unmarshal(data, &o) != nil || o["url"] != r.URL || o["relayId"] != r.RelayID || o["keyId"] != r.KeyID || o["secret"] != r.Secret || o["name"] != "Home relay" {
		t.Errorf("decoded: %v", o)
	}
}

// A relay's keys, as the relay reads them (tickets.ts hostSecrets: "keyId:secret" joined by ","): two
// servers' keys both read back, and each server's code carries its own.
func TestRelayKeys(t *testing.T) {
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	r := newRelay("docker")
	r.URL = "http://192.168.1.20:8787"
	op := &relayOp{what: "add", r: r, keyName: "Key 1"}
	keys := op.firstKey()
	r = op.r
	r.Keys = append(r.Keys, relayKey{KeyID: r.newKeyID("Key 2"), Name: "Key 2"})
	keys[r.Keys[1].KeyID] = newPartyRelay("x", "").Secret
	if r.Keys[0].KeyID != "key-1" || r.Keys[1].KeyID != "key-2" {
		t.Errorf("key ids: %+v", r.Keys)
	}
	if err := writeRelayKeys(r.Dir, r, keys); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(relayKeysPath(r.Dir))
	text := strings.TrimSpace(string(data))
	parts := strings.Split(text, ",")
	if len(parts) != 2 || strings.Contains(text, "\n") {
		t.Fatalf("keys file: %q", data)
	}
	for _, p := range parts {
		id, secret, ok := strings.Cut(p, ":")
		if b, err := base64.RawURLEncoding.DecodeString(secret); !ok || keys[id] != secret || err != nil || len(b) < 32 {
			t.Errorf("entry %q", p)
		}
	}
	if info, _ := os.Stat(relayKeysPath(r.Dir)); info.Mode().Perm() != 0o644 {
		t.Error("keys file mode")
	}
	if info, _ := os.Stat(r.Dir); info.Mode().Perm() != 0o700 {
		t.Error("folder mode")
	}
	_ = saveRelay(r, false)
	c1, _ := r.codeFor("key-1")
	c2, _ := r.codeFor("key-2")
	if c1 == c2 || !strings.HasPrefix(c1, codePrefix) {
		t.Error("codes")
	}
	all := strings.Join(relaySecrets(), " ")
	if !strings.Contains(all, keys["key-1"]) || !strings.Contains(all, keys["key-2"]) {
		t.Error("relay secrets not found for cleaning logs")
	}
	if list, _ := loadRelays(); len(list) != 1 || list[0].Name != "Home relay" {
		t.Errorf("saved: %+v", list)
	}
	if n := newRelay("docker"); n.Name != "Home relay 2" || n.Slug != "home-relay-2" {
		t.Errorf("second relay: %s %s", n.Name, n.Slug)
	}
}

func TestRelayFiles(t *testing.T) {
	r := savedRelay{Name: "Home relay", Slug: "home-relay", RelayID: "abc", Namespace: "nightcap", Node: "k3worker1", HostPort: 8788, Dir: t.TempDir()}
	c := relayCompose(r, "nightcap-relay-home-relay", 8788)
	for _, want := range []string{"name: nightcap-relay-home-relay", `"8788:8787"`, "env_file: relay.env", "file: ./party-host-keys", "# TUNNEL_PORT"} {
		if !strings.Contains(c, want) {
			t.Errorf("compose hasn't %q:\n%s", want, c)
		}
	}
	if strings.Contains(relayCompose(r, "", 8787), "\nname: ") {
		t.Error("another machine's compose names a project")
	}
	y := kubeRelay(r)
	for _, want := range []string{"app.kubernetes.io/part-of: nightcap-relay", "app.kubernetes.io/instance: nightcap-relay-home-relay", "hostPort: 8788",
		`kubernetes.io/hostname: "k3worker1"`, "automountServiceAccountToken: false", "mountPath: /etc/party"} {
		if !strings.Contains(y, want) {
			t.Errorf("kubernetes hasn't %q", want)
		}
	}
	if strings.Contains(y, "part-of: nightcap\n") || strings.Contains(y, "kind: Service") {
		t.Error("labelled as a server's part, or behind a Service")
	}
}

// What runs is what the screen lists, for each change.
func TestRelayStepsRunAsListed(t *testing.T) {
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	for _, where := range []string{"docker", "kubernetes", "elsewhere"} {
		for _, what := range []string{"add", "key", "unkey", "start", "fix", "address", "rename", "remove"} {
			if where == "elsewhere" && (what == "start" || what == "fix") || where != "elsewhere" && what == "address" || where == "kubernetes" && what == "fix" {
				continue
			}
			if what == "rename" && where == "" {
				continue
			}
			o := &relayOp{what: what, r: savedRelay{Where: where, Dir: t.TempDir()}, keyName: "Home"}
			var ran []string
			o.run(func(title string, _ func() (string, error)) bool { ran = append(ran, title); return true })
			if strings.Join(ran, " / ") != strings.Join(o.steps(), " / ") {
				t.Errorf("%s %s:\n ran    %v\n listed %v", where, what, ran, o.steps())
			}
		}
	}
}

func TestRelayName(t *testing.T) {
	for in, want := range map[string]string{"  Cabin   parties ": "Cabin parties", "": "", strings.Repeat("a", 31): ""} {
		if got, err := relayName(in); got != want || (want == "") != (err != nil) {
			t.Errorf("%q: %q %v", in, got, err)
		}
	}
}

// The relay's id and name are in relay.env (the tool's), not compose.yaml (the owner's); a new relay
// never takes another's folder.
func TestRelayEnvAndFolder(t *testing.T) {
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	r := savedRelay{Name: "VPS relay", RelayID: "abc123", Dir: t.TempDir()}
	if c := relayCompose(r, "", 8787); strings.Contains(c, "abc123") || strings.Contains(c, "VPS relay") {
		t.Errorf("id or name in compose:\n%s", c)
	}
	if e := relayEnv(r); !strings.Contains(e, "PARTY_RELAY_ID=abc123") || !strings.Contains(e, "PARTY_NAME='VPS relay'") {
		t.Errorf("relay.env:\n%s", e)
	}
	_ = os.MkdirAll(filepath.Join(relaysDir(), "home-relay"), 0o700) // (a folder left from an earlier one)
	if n := newRelay("elsewhere"); n.Dir == filepath.Join(relaysDir(), "home-relay") || n.Name != "Home relay" {
		t.Errorf("a new relay took an old folder, or a numbered name: %s %s", n.Name, n.Dir)
	}
}
