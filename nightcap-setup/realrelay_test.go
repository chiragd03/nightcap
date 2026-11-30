package main

import (
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// A real relay on this computer's Docker (NIGHTCAP_REAL_RELAY=1; asked on this computer's own address,
// NIGHTCAP_RELAY_IP, as a firewall may keep its home address from it): made for one server, a second
// added (restarted with two keys: it must start and answer), one taken out, then removed.
func TestRealRelayDocker(t *testing.T) {
	if os.Getenv("NIGHTCAP_REAL_RELAY") == "" {
		t.Skip("NIGHTCAP_REAL_RELAY=1")
	}
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	ip := os.Getenv("NIGHTCAP_RELAY_IP")
	steps := func(o *relayOp) bool {
		return o.run(func(title string, fn func() (string, error)) bool {
			start := time.Now()
			note, err := fn()
			t.Logf("  %s %s: %v %s (%s)", o.what, title, err, note, time.Since(start).Round(time.Second))
			return err == nil
		})
	}
	add := &relayOp{what: "add", r: newRelay("docker"), ip: ip, keyName: "Key 1"}
	if !steps(add) {
		t.Fatal("making it failed")
	}
	r := freshRelay(add.r)
	defer func() {
		if !steps(&relayOp{what: "remove", r: r}) {
			t.Error("removing it failed")
		}
		if out, _ := composeOut(r.Dir, "ps", "-a"); strings.Contains(out, "relay") {
			t.Errorf("its container stays: %s", out)
		}
	}()
	// An older relay (1.0.0, without /v1/check), then "Update it".
	r.Image = oldPartyImage
	if err := saveRelay(r, false); err != nil {
		t.Fatal(err)
	}
	mine := "      # the owner's own line (a tunnel, say): kept through Update\n"
	c := strings.Replace(relayCompose(r, relayProject(r), r.HostPort), "    restart: unless-stopped\n", "    restart: unless-stopped\n"+mine, 1)
	if err := os.WriteFile(r.Dir+"/compose.yaml", []byte(c), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := composeLong(r.Dir, "up", "-d"); err != nil {
		t.Fatal(err)
	}
	if _, err := (&relayOp{r: r}).answers(); err != nil {
		t.Fatal(err)
	}
	if !freshRelay(r).outdated() || checkStatus(t, r.URL) != 404 {
		t.Fatalf("the old relay isn't old: %d", checkStatus(t, r.URL))
	}
	if !steps(&relayOp{what: "update", r: r}) {
		t.Fatal("updating it failed")
	}
	if r = freshRelay(r); r.outdated() || checkStatus(t, r.URL) != 401 {
		t.Errorf("after updating: %s, /v1/check %d", r.Image, checkStatus(t, r.URL))
	}
	if got, _ := os.ReadFile(r.Dir + "/compose.yaml"); !strings.Contains(string(got), mine) || !strings.Contains(string(got), partyImage) {
		t.Errorf("Update undid the owner's compose.yaml:\n%s", got)
	}
	if !steps(&relayOp{what: "key", r: r, keyName: "Key 2"}) {
		t.Fatal("adding a second server failed")
	}
	r = freshRelay(r)
	keys, _ := readRelayKeys(r.Dir)
	if len(r.Keys) != 2 || len(keys) != 2 {
		t.Errorf("keys: %+v %d", r.Keys, len(keys))
	}
	if out, _ := composeOut(r.Dir, "logs", "relay"); strings.Contains(out, "PARTY_HOST_KEYS entry") {
		t.Errorf("the relay refused its keys:\n%s", out)
	}
	if !steps(&relayOp{what: "rename", r: r, name: "Cabin parties"}) {
		t.Fatal("renaming it failed")
	}
	if out, _ := composeOut(r.Dir, "exec", "-T", "relay", "printenv", "PARTY_NAME"); strings.TrimSpace(out) != "Cabin parties" {
		t.Errorf("its name inside: %q", out)
	}
	r = freshRelay(r)
	if !steps(&relayOp{what: "unkey", r: r, keyID: "key-1"}) {
		t.Fatal("taking one out failed")
	}
	if r = freshRelay(r); len(r.Keys) != 1 || r.Keys[0].KeyID != "key-2" {
		t.Errorf("after taking one out: %+v", r.Keys)
	}
	// Behind a tunnel: an https:// address, kept (Fix its address isn't offered for it).
	addr := &relayOp{what: "address", r: r, url: "https://party.example.com"}
	if !steps(addr) || addr.warn == "" {
		t.Errorf("changing its address: warned %q", addr.warn)
	}
	s := relayScreen{r: r}
	if s.toOne(""); s.r.URL != "https://party.example.com" || slices.ContainsFunc(s.list.opts, func(o option) bool { return o.value == "fix" }) {
		t.Errorf("after: %s, %+v", s.r.URL, s.list.opts)
	}
}

// The same on a real cluster (NIGHTCAP_REAL_KUBE_NS: a namespace made and removed with it).
func TestRealRelayKube(t *testing.T) {
	ns := os.Getenv("NIGHTCAP_REAL_KUBE_NS")
	if ns == "" {
		t.Skip("NIGHTCAP_REAL_KUBE_NS")
	}
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	nodes, err := kubeNodes("")
	if err != nil || len(nodes) == 0 {
		t.Fatalf("nodes: %v %v", nodes, err)
	}
	steps := func(o *relayOp) bool {
		return o.run(func(title string, fn func() (string, error)) bool {
			start := time.Now()
			note, err := fn()
			t.Logf("  %s %s: %v %s (%s)", o.what, title, err, note, time.Since(start).Round(time.Second))
			return err == nil
		})
	}
	r := newRelay("kubernetes")
	r.Namespace, r.Node = ns, nodes[len(nodes)-1][0]
	add := &relayOp{what: "add", r: r, ip: nodes[len(nodes)-1][1], keyName: "Key 1"}
	if !steps(add) {
		t.Fatal("making it failed")
	}
	r = freshRelay(add.r)
	if !r.MadeNamespace {
		t.Error("its namespace wasn't marked as made for it")
	}
	if id, err := partyInfo(r.URL); err != nil || id != r.RelayID {
		t.Errorf("/v1/info from here: %q %v", id, err)
	}
	old := r
	old.Image = oldPartyImage
	if err := saveRelay(old, false); err != nil {
		t.Fatal(err)
	}
	if err := (&relayOp{r: old}).kubeApply(false); err != nil {
		t.Fatal(err)
	}
	if !steps(&relayOp{what: "update", r: old}) {
		t.Error("updating it failed")
	}
	image, _ := kubectlQuick("", "-n", ns, "get", "deployment/"+kubeRelayName(r), "-o", "jsonpath={..containers[0].image}")
	if r = freshRelay(r); r.outdated() || image != partyImage {
		t.Errorf("after updating: saved %s, running %s", r.Image, image)
	}
	if !steps(&relayOp{what: "key", r: r, keyName: "Key 2"}) {
		t.Error("adding a second server failed")
	}
	if !steps(&relayOp{what: "remove", r: freshRelay(r)}) {
		t.Error("removing it failed")
	}
}

const oldPartyImage = "docker.io/chiragdahiya3/nightcap-party:1.0.0"

// checkStatus is what the relay's /v1/check answers with no ticket (401 on 1.0.1, 404 before it).
func checkStatus(t *testing.T, url string) int {
	resp, err := http.Get(url + "/v1/check")
	if err != nil {
		t.Logf("/v1/check: %v", err)
		return 0
	}
	resp.Body.Close()
	return resp.StatusCode
}
