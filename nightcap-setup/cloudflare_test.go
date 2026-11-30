package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorkerToml(t *testing.T) {
	r := savedRelay{Worker: "nightcap-relay-home", RelayID: "abc123", Name: `Cabin "parties"`}
	toml, err := workerToml(r)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`name = "nightcap-relay-home"`, `main = "worker.js"`, `PARTY_RELAY_ID = "abc123"`, `PARTY_NAME = "Cabin \"parties\""`,
		`new_sqlite_classes`, `class_name = "PartyRoom"`, `workers_dev = true`} {
		if !strings.Contains(toml, want) {
			t.Errorf("hasn't %s", want)
		}
	}
	if strings.Contains(toml, "PARTY_HOST_KEYS =") || strings.Contains(toml, `main = "relay/worker.ts"`) {
		t.Error("keys as a setting, or the source as main")
	}
	if len(workerJS) < 10000 || !strings.Contains(string(workerJS), "PartyRoom") || strings.TrimSpace(wranglerVersion) == "" {
		t.Error("the Worker isn't carried")
	}
}

func TestWorkerName(t *testing.T) {
	r := savedRelay{Slug: strings.Repeat("long-name-", 8)}
	for _, n := range []int{1, 2, 12} {
		name := workerName(r, n)
		if len(name) > 54 || strings.HasSuffix(name, "-") || !strings.HasPrefix(name, "nightcap-relay-") {
			t.Errorf("%q", name)
		}
	}
	if workerName(savedRelay{Slug: "home-relay"}, 2) != "nightcap-relay-home-relay-2" {
		t.Error(workerName(savedRelay{Slug: "home-relay"}, 2))
	}
}

func TestCloudflareOutdated(t *testing.T) {
	if (savedRelay{Where: "cloudflare", Image: workerVersion()}).outdated() || !(savedRelay{Where: "cloudflare", Image: "cloudflare:000000000000"}).outdated() {
		t.Error("a Worker's version")
	}
	if (savedRelay{Where: "cloudflare", Image: partyImage}).outdated() == false {
		t.Error("a Docker image on a Worker")
	}
}

func TestWranglerError(t *testing.T) {
	out := "\n✘ [ERROR] A request to the Cloudflare API failed.\n  Bad thing here. [code: 1234]\n"
	if e := wranglerError(out).Error(); e != "Cloudflare: A request to the Cloudflare API failed. Bad thing here. [code: 1234]" {
		t.Error(e)
	}
	if e := wranglerError("You need to register a workers.dev subdomain before publishing").Error(); !strings.Contains(e, "workers.dev name") {
		t.Error(e)
	}
}

// Update changes only the image line: the owner's tunnel (or anything else) in compose.yaml stays.
func TestNewComposeImage(t *testing.T) {
	dir := t.TempDir()
	r := savedRelay{Image: "docker.io/chiragdahiya3/nightcap-party:1.0.0"}
	c := relayCompose(r, "p", 8787) + "  tunnel:\n    image: cloudflare/cloudflared:latest\n"
	c = strings.Replace(c, `# TUNNEL_PORT: "8788"`, `TUNNEL_PORT: "8788"`, 1)
	_ = os.WriteFile(filepath.Join(dir, "compose.yaml"), []byte(c), 0o644)
	if err := newComposeImage(dir); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(filepath.Join(dir, "compose.yaml"))
	if want := strings.Replace(c, r.Image, partyImage, 1); string(got) != want {
		t.Errorf("changed more than the image:\n%s", got)
	}
	_ = os.WriteFile(filepath.Join(dir, "compose.yaml"), []byte("services:\n  relay:\n    image: mine\n"), 0o644)
	if newComposeImage(dir) == nil {
		t.Error("no relay image: changed anyway")
	}
}

// Change its address on every relay; Fix its address only for a home one.
func TestRelayAddressChoices(t *testing.T) {
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	for _, c := range []struct {
		r          savedRelay
		change     bool
		fixAllowed bool
	}{
		{savedRelay{Where: "docker", URL: "https://party.example.com", HostPort: 8787}, true, false},
		{savedRelay{Where: "kubernetes", URL: "http://192.168.1.9:8787"}, true, false},
		{savedRelay{Where: "cloudflare", URL: "https://nightcap-relay-x.me.workers.dev"}, true, false},
		{savedRelay{Where: "elsewhere"}, false, false},
	} {
		s := relayScreen{r: c.r}
		s.toOne("")
		var change, fix bool
		for _, o := range s.list.opts {
			change = change || o.title == "Change its address"
			fix = fix || o.value == "fix"
		}
		if change != c.change || fix && !c.fixAllowed {
			t.Errorf("%s %s: change %v, fix %v", c.r.Where, c.r.URL, change, fix)
		}
	}
}

func TestRelayNameCleaned(t *testing.T) {
	if got, _ := relayName("Family 👨‍👩‍👧 ­party​"); got != "Family 👨👩👧 party" {
		t.Errorf("%q", got)
	}
	if workersSubdomain("https://nightcap-relay-x.me.workers.dev") != "me.workers.dev" || workersSubdomain("https://party.example.com") != "" {
		t.Error("workersSubdomain")
	}
}

// A half-made Cloudflare relay offers only finishing it, or removing it.
func TestCloudflareHalfMade(t *testing.T) {
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	s := relayScreen{r: savedRelay{Where: "cloudflare", Status: settingUp, Worker: "nightcap-relay-x"}}
	s.toOne("")
	if len(s.list.opts) != 2 || s.list.opts[0].value != "finish" || s.list.opts[1].value != "remove" {
		t.Errorf("%+v", s.list.opts)
	}
}
