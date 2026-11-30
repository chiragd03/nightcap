package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Watch party relays are their own thing in Manage: one relay can serve several Nightcap servers,
// each with its own key and its own connection code (pasted on that server's owner page). A relay
// runs on this computer's Docker, on a Kubernetes cluster, on Cloudflare (cloudflare.go), or on
// another machine (from a folder of its files). Its keys are read only as it starts: adding or taking out a server restarts it.

// savedRelay is a relay made here. Its keys' secrets are only in its folder.
type savedRelay struct {
	Name          string     `json:"name"`
	Slug          string     `json:"slug"`
	Where         string     `json:"where"` // docker, kubernetes, cloudflare or elsewhere
	Dir           string     `json:"dir"`   // its folder (its compose file and keys file)
	URL           string     `json:"url"`   // the address TVs reach it at
	RelayID       string     `json:"relayId"`
	Image         string     `json:"image,omitempty"`    // as run (once got)
	HostPort      int        `json:"hostPort,omitempty"` // on Docker or a node: its port
	Context       string     `json:"context,omitempty"`  // on Kubernetes
	Namespace     string     `json:"namespace,omitempty"`
	Node          string     `json:"node,omitempty"`
	MadeNamespace bool       `json:"madeNamespace,omitempty"`
	Account       string     `json:"account,omitempty"` // on Cloudflare: its account, and its Worker
	Worker        string     `json:"worker,omitempty"`
	Status        string     `json:"status,omitempty"` // settingUp until it's running
	Keys          []relayKey `json:"keys,omitempty"`
	Created       time.Time  `json:"created"`
}

// relayKey is one server's key in a relay.
type relayKey struct {
	KeyID string    `json:"keyId"`
	Name  string    `json:"name"` // Key 1, Key 2…
	Added time.Time `json:"added"`
}

func relaysFile() string { return filepath.Join(setupHome(), "relays.json") }
func relaysDir() string  { return filepath.Join(setupHome(), "relays") }

func loadRelays() ([]savedRelay, error) {
	data, err := os.ReadFile(relaysFile())
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var list []savedRelay
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, fmt.Errorf("%s can't be read: %v", tildePath(relaysFile()), err)
	}
	return list, nil
}

// saveRelay saves a relay (replacing the one with its folder), or takes it out.
func saveRelay(r savedRelay, gone bool) error {
	if err := os.MkdirAll(setupHome(), 0o700); err != nil {
		return err
	}
	list, err := loadRelays()
	if err != nil {
		return err
	}
	i := slices.IndexFunc(list, func(x savedRelay) bool { return x.Dir == r.Dir })
	switch {
	case gone && i >= 0:
		list = slices.Delete(list, i, i+1)
	case !gone && i >= 0:
		list[i] = r
	case !gone:
		list = append(list, r)
	}
	data, _ := json.MarshalIndent(list, "", "  ")
	return writeWhole(relaysFile(), append(data, '\n'))
}

// freshRelay is a relay as saved now (the one given, if it isn't saved).
func freshRelay(r savedRelay) savedRelay {
	list, _ := loadRelays()
	for _, x := range list {
		if x.Dir == r.Dir {
			return x
		}
	}
	return r
}

// The relay's keys, in its folder: party-host-keys holds them all as the relay reads them
// ("keyId:secret,keyId:secret"), readable by its user (1000) as Docker mounts it; the folder is
// its owner's only.
func relayKeysPath(dir string) string { return filepath.Join(dir, "party-host-keys") }

func readRelayKeys(dir string) (map[string]string, error) {
	data, err := os.ReadFile(relayKeysPath(dir))
	if err != nil {
		return nil, errors.New("its keys file isn't there any more")
	}
	keys := map[string]string{}
	for _, e := range strings.Split(strings.TrimSpace(string(data)), ",") {
		if id, secret, ok := strings.Cut(strings.TrimSpace(e), ":"); ok && id != "" {
			keys[id] = secret
		}
	}
	return keys, nil
}

func writeRelayKeys(dir string, r savedRelay, keys map[string]string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(dir, 0o700)
	var parts []string
	for _, k := range r.Keys {
		if s := keys[k.KeyID]; s != "" {
			parts = append(parts, k.KeyID+":"+s)
		}
	}
	path := relayKeysPath(dir)
	if err := os.WriteFile(path, []byte(strings.Join(parts, ",")+"\n"), 0o644); err != nil {
		return err
	}
	return os.Chmod(path, 0o644)
}

// relaySecrets is every relay key's secret (for cleaning logs).
func relaySecrets() []string {
	var out []string
	list, _ := loadRelays()
	for _, r := range list {
		keys, _ := readRelayKeys(r.Dir)
		for _, s := range keys {
			out = append(out, s)
		}
	}
	return out
}

// codeFor is a server's connection code for a relay.
func (r savedRelay) codeFor(keyID string) (string, error) {
	keys, err := readRelayKeys(r.Dir)
	if err != nil {
		return "", err
	}
	if r.URL == "" {
		return "", errors.New("set its address first: the code tells servers where it is")
	}
	secret := keys[keyID]
	if secret == "" {
		return "", errors.New("that server's key isn't in its keys file any more")
	}
	return partyRelay{URL: r.URL, RelayID: r.RelayID, KeyID: keyID, Secret: secret, Name: r.Name}.code(), nil
}

// newKeyID is a key id for a server in a relay: its slug, made unique there.
func (r savedRelay) newKeyID(name string) string {
	base := pluginID(name)
	if base == "" {
		base = "server"
	}
	id := base
	for n := 2; slices.ContainsFunc(r.Keys, func(k relayKey) bool { return k.KeyID == id }); n++ {
		id = fmt.Sprintf("%s-%d", base, n)
	}
	return id
}

// relayCompose is the relay's compose file (its own project on Docker here; another machine's).
func relayCompose(r savedRelay, project string, port int) string {
	var c strings.Builder
	w := func(format string, a ...any) { fmt.Fprintf(&c, format+"\n", a...) }
	w("# A Nightcap watch party relay. Made by nightcap-setup; yours to change (relay.env and party-host-keys are its).")
	if project != "" {
		w("name: %s", project)
	}
	w("services:")
	w("  relay:")
	w("    image: %s", relayImage(r))
	w("    restart: unless-stopped")
	w("    ports:")
	w("      - \"%d:%d\"", port, partyPort)
	w("    env_file: relay.env   # (its id and name: nightcap-setup's)")
	w("    environment:")
	w("      PORT: \"%d\"", partyPort)
	w("      PARTY_HOST_KEYS_FILE: /run/secrets/party_host_keys")
	w("      # Behind a tunnel in this container's network: it listens here too, and believes who's calling.")
	w("      # TUNNEL_PORT: \"8788\"")
	w("      # TUNNEL_HOST: 127.0.0.1")
	w("    secrets: [party_host_keys]")
	w("secrets:")
	w("  party_host_keys:")
	w("    file: ./party-host-keys")
	return c.String()
}

// relayImage is the relay's image: the one it runs, or the newest for one not made yet.
func relayImage(r savedRelay) string {
	if r.Image != "" {
		return r.Image
	}
	return partyImage
}

// outdated is whether the relay runs an older relay than this tool's (servers may refuse it). Another
// machine's isn't known: its compose.yaml is the owner's.
func (r savedRelay) outdated() bool {
	newest := partyImage
	if r.Where == "cloudflare" {
		newest = workerVersion()
	}
	return r.Where != "elsewhere" && r.Status != settingUp && r.Image != "" && r.Image != newest
}

// partyVersion is the newest relay's version (1.0.1).
func partyVersion() string { return partyImage[strings.LastIndex(partyImage, ":")+1:] }

func relayReadme(r savedRelay) string {
	return fmt.Sprintf("# %s\n\nA Nightcap watch party relay. Start it with `docker compose up -d`. Then in nightcap-setup, set its\naddress (where TVs reach it) and paste each key's code on a server's owner page, under Watch parties.\n\n"+
		"- compose.yaml is yours: change it as your machine needs (networks, a proxy, a tunnel).\n"+
		"- relay.env (its id and name) and party-host-keys (its keys) are nightcap-setup's: after a change\n"+
		"  there, copy them here again and run `docker compose up -d --force-recreate`.\n"+
		"- party-host-keys is secret: keep it private, and readable by the relay's user (1000).\n"+
		"- Behind a tunnel or proxy, point it at port 8788 (TUNNEL_PORT in compose.yaml), with the tunnel in the\n"+
		"  relay's own network: on 8787 every friend counts as one caller and shares one rate limit.\n", r.Name)
}

// relayEnv is the relay's id and name, as its compose file takes them (env_file).
func relayEnv(r savedRelay) string {
	return "# This relay's id and name. Made by nightcap-setup: changed from it.\nPARTY_RELAY_ID=" + r.RelayID + "\nPARTY_NAME=" + quoteEnv(r.Name) + "\n"
}

func writeRelayEnv(r savedRelay) error {
	return os.WriteFile(filepath.Join(r.Dir, "relay.env"), []byte(relayEnv(r)), 0o644)
}

// homeAddresses is this computer's home network addresses, on its real network links (not a VPN's,
// nor Docker's own).
func homeAddresses() []string {
	var out []string
	ifs, _ := net.Interfaces()
	for _, i := range ifs {
		name := strings.ToLower(i.Name)
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}
		skip := false
		for _, p := range []string{"utun", "tun", "tap", "ppp", "ipsec", "wg", "docker", "br-", "veth", "bridge", "vmnet", "vboxnet", "cni", "flannel", "cali", "tailscale", "zt", "awdl", "llw", "anpi"} {
			if strings.HasPrefix(name, p) {
				skip = true
			}
		}
		if skip {
			continue
		}
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			pfx, err := netip.ParsePrefix(a.String())
			if err != nil || !pfx.Addr().Is4() {
				continue
			}
			for _, n := range homeNets {
				if n.Contains(pfx.Addr()) {
					out = append(out, pfx.Addr().String())
				}
			}
		}
	}
	return out
}

// stillHere is whether an address is still one of this computer's.
func stillHere(ip string) bool {
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if pfx, err := netip.ParsePrefix(a.String()); err == nil && pfx.Addr().String() == ip {
			return true
		}
	}
	return false
}

// localDocker is whether Docker runs on this computer (a relay published by it is on its network).
func localDocker() bool {
	h := os.Getenv("DOCKER_HOST")
	return h == "" || strings.HasPrefix(h, "unix://") || strings.HasPrefix(h, "npipe://")
}

// partyInfo asks a relay who it is (GET /v1/info, never redirected): its relay id.
func partyInfo(url string) (string, error) {
	id, _, err := partyInfoNamed(url)
	return id, err
}

// partyInfoNamed is partyInfo with the name the relay shows.
func partyInfoNamed(url string) (string, string, error) {
	client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(strings.TrimRight(url, "/") + "/v1/info")
	if err != nil {
		return "", "", errors.New("it doesn't answer at " + url)
	}
	defer resp.Body.Close()
	var info struct {
		Proto   int     `json:"proto"`
		Name    string  `json:"name"`
		RelayID *string `json:"relayId"`
	}
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK || json.Unmarshal(data, &info) != nil || info.Proto != 1 {
		return "", "", errors.New("something answers at " + url + ", but not a party relay")
	}
	if info.RelayID == nil {
		return "", "", errors.New("the relay isn't set up yet (it has no relay id)")
	}
	return *info.RelayID, info.Name, nil
}
