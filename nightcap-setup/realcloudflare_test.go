package main

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"
	"time"
)

// A real relay on Cloudflare (NIGHTCAP_REAL_CLOUDFLARE=1, this computer signed in with wrangler): made
// with a key (it then has keys: /v1/check says 401 to no ticket, not 503), a second key, one taken
// out, renamed (its name on /v1/info), updated, then removed (its Worker gone).
func TestRealRelayCloudflare(t *testing.T) {
	if os.Getenv("NIGHTCAP_REAL_CLOUDFLARE") == "" {
		t.Skip("NIGHTCAP_REAL_CLOUDFLARE=1")
	}
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	steps := func(o *relayOp) bool {
		return o.run(func(title string, fn func() (string, error)) bool {
			start := time.Now()
			note, err := fn()
			t.Logf("  %s %s: %v %s (%s)", o.what, title, err, note, time.Since(start).Round(time.Second))
			return err == nil
		})
	}
	in := &relayOp{what: "signin", r: newRelay("cloudflare")}
	if !steps(in) || len(in.accounts) == 0 {
		t.Fatal("signing in failed")
	}
	r := in.r
	r.Name, r.Account, r.Slug = "Nightcap test relay", in.accounts[0].ID, "test-"+hexSecret(3) // (a new Worker each time)
	add := &relayOp{what: "add", r: r, keyName: "Key 1"}
	ok := steps(add)
	r = freshRelay(add.r)
	defer func() {
		if !steps(&relayOp{what: "remove", r: freshRelay(r)}) {
			t.Errorf("removing it failed: delete the Worker %s yourself", r.Worker)
		}
		for end := time.Now().Add(90 * time.Second); ; time.Sleep(5 * time.Second) { // (a moment to reach everywhere)
			if _, err := partyInfo(r.URL); err != nil {
				break
			}
			if time.Now().After(end) {
				t.Errorf("%s still answers", r.URL)
				break
			}
		}
	}()
	if !ok {
		t.Fatal("making it failed")
	}
	keys, _ := readRelayKeys(r.Dir)
	if got := ticketCheck(r, "key-1", keys["key-1"]); got != 200 {
		t.Errorf("a ticket with its key: %d", got)
	}
	if !steps(&relayOp{what: "key", r: r, keyName: "Key 2"}) {
		t.Fatal("adding a key failed")
	}
	if !steps(&relayOp{what: "unkey", r: freshRelay(r), keyID: "key-1"}) {
		t.Fatal("taking a key out failed")
	}
	r = freshRelay(r)
	if len(r.Keys) != 1 || ticketCheck(r, "key-1", keys["key-1"]) != 401 {
		t.Errorf("after taking one out: %+v", r.Keys)
	}
	keys, _ = readRelayKeys(r.Dir)
	if !steps(&relayOp{what: "rename", r: r, name: "Cabin 👨\u200d👩\u200d👧 parties"}) {
		t.Fatal("renaming it failed")
	}
	if name := infoName(r.URL); name != "Cabin 👨👩👧 parties" {
		t.Errorf("its name: %q", name)
	}
	if !steps(&relayOp{what: "update", r: freshRelay(r)}) {
		t.Error("updating it failed")
	}
	if ticketCheck(r, "key-2", keys["key-2"]) != 200 {
		t.Error("its keys went with the update")
	}
}

func infoName(url string) string {
	resp, err := http.Get(url + "/v1/info")
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	var info struct{ Name string }
	_ = json.NewDecoder(resp.Body).Decode(&info)
	return info.Name
}
