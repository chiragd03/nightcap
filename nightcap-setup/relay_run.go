package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
)

// relayOp is one change to a relay, a step at a time.
type relayOp struct {
	what    string // signin (Cloudflare), add, key, unkey, start, fix, address, rename, update, remove
	name    string // rename: its new name
	r       savedRelay
	ip      string // add/fix on Docker: the home address it's reached at
	keyName string // key: its name (Key 1…)
	keyID   string // key: the new key (set by it); unkey: the one to take out
	url     string // address: its new address
	warn    string // said after it's done (an address that doesn't answer yet)
	// signin: the Cloudflare accounts this computer is signed in to.
	accounts []cfAccount
	gone     string // unkey: the secret of the key taken out
}

func (o *relayOp) steps() []string {
	if o.r.Where == "cloudflare" {
		switch o.what {
		case "signin":
			return []string{"Getting Cloudflare's tool", "Signing in to Cloudflare (your browser may open)"}
		case "add":
			return []string{"Sending it to Cloudflare", "Giving it its keys", "Checking it answers"}
		case "key", "unkey":
			return []string{"Giving it its keys", "Checking it answers"}
		case "rename", "update":
			return []string{"Sending it to Cloudflare", "Checking it answers"}
		}
	}
	switch o.what {
	case "key", "unkey":
		if o.r.Where == "elsewhere" {
			return []string{"Writing its keys file"}
		}
		return []string{"Restarting it", "Checking it answers"}
	case "start":
		return []string{"Starting it", "Checking it answers"}
	case "update":
		return []string{"Getting the image", "Restarting it", "Checking it answers"}
	case "fix":
		return []string{"Checking it answers"}
	case "address":
		if o.r.Where != "elsewhere" {
			return []string{"Checking it answers"}
		}
		return []string{"Writing its files"}
	case "rename":
		if o.r.Where == "elsewhere" {
			return []string{"Writing its files"}
		}
		return []string{"Restarting it", "Checking it answers"}
	case "remove":
		return []string{"Stopping it"}
	}
	if o.r.Where == "elsewhere" {
		return []string{"Writing its files"}
	}
	return []string{"Getting the image", "Starting it", "Checking it answers"}
}

func (o *relayOp) keep() error { return saveRelay(o.r, false) }

// newRelay is a relay about to be made: its name, folder and ids.
func newRelay(where string) savedRelay {
	list, _ := loadRelays()
	name := partyName // (numbered only when another saved relay has it)
	for n := 2; slices.ContainsFunc(list, func(r savedRelay) bool { return r.Name == name }); n++ {
		name = fmt.Sprintf("%s %d", partyName, n)
	}
	slug := relayFolder(name)
	pr := newPartyRelay(slug, name)
	return savedRelay{Name: name, Slug: slug, Where: where, Dir: filepath.Join(relaysDir(), slug), RelayID: pr.RelayID, Status: settingUp, Created: time.Now()}
}

func (o *relayOp) run(step stepFn) bool {
	if o.what != "add" && o.what != "signin" {
		o.r = freshRelay(o.r)
	}
	if name, err := relayName(o.name); o.what == "rename" && err == nil {
		o.name = name // (as the relay shows it)
	}
	switch {
	case o.what == "signin":
		return o.signIn(step)
	case o.what == "address" && o.r.Where != "elsewhere":
		return o.changeAddress(step)
	case o.what == "key":
		return o.addKey(step)
	case o.what == "unkey":
		return o.dropKey(step)
	case o.r.Where == "cloudflare": // (add, rename, update, remove)
		return o.runCloudflare(step)
	case o.what == "rename":
		return o.rename(step)
	case o.what == "update":
		return o.update(step)
	case o.r.Where == "elsewhere":
		return o.runElsewhere(step)
	case o.r.Where == "kubernetes":
		return o.runKube(step)
	}
	return o.runDocker(step)
}

func relayProject(r savedRelay) string { return "nightcap-relay-" + r.Slug }

// answers waits for the relay to say it's this one (half a minute at most).
func (o *relayOp) answers() (string, error) {
	var id string
	var err error
	for end := time.Now().Add(30 * time.Second); time.Now().Before(end); time.Sleep(2 * time.Second) {
		if id, err = partyInfo(o.r.URL); err == nil {
			break
		}
	}
	if err != nil {
		hint := " (is this computer's firewall letting other devices in?)"
		if o.r.Where == "kubernetes" {
			hint = " (your TVs may not reach this cluster)"
		}
		return "", fmt.Errorf("%v%s", err, hint)
	}
	if id != o.r.RelayID {
		return "", errors.New("another relay answers at " + o.r.URL)
	}
	return o.r.URL, nil
}

// --- On this computer's Docker: its own Compose project in its folder.

func (o *relayOp) runDocker(step stepFn) bool {
	dir := o.r.Dir
	switch o.what {
	case "remove":
		return step("Stopping it", func() (string, error) {
			if o.r.Image != "" {
				if _, err := composeLong(dir, "down", "--remove-orphans"); err != nil && !strings.Contains(strings.ToLower(err.Error()), "no such") {
					return "", err
				}
			}
			if err := saveRelay(o.r, true); err != nil {
				return "", err
			}
			return "", os.RemoveAll(dir)
		})
	case "start":
		return step("Starting it", func() (string, error) {
			_, err := composeLong(dir, "up", "-d")
			return "", err
		}) && step("Checking it answers", o.answers)
	case "fix": // (this computer's address changed: the relay is the same, its address new)
		return step("Checking it answers", func() (string, error) {
			o.r.URL = fmt.Sprintf("http://%s:%d", o.ip, o.r.HostPort)
			if _, err := o.answers(); err != nil {
				return "", err
			}
			return o.r.URL, o.keep()
		})
	}
	return step("Getting the image", func() (string, error) {
		if o.r.HostPort = freeRelayPort(); o.r.HostPort == 0 {
			return "", errors.New("no free port for it on this computer (8787 to 8886)")
		}
		o.r.URL = fmt.Sprintf("http://%s:%d", o.ip, o.r.HostPort)
		if err := writeRelayKeys(dir, o.r, o.firstKey()); err != nil {
			return "", err
		}
		if err := o.keep(); err != nil { // (saved before it runs: Remove finds it)
			return "", err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		if out, err := exec.CommandContext(ctx, "docker", "pull", "--quiet", partyImage).CombinedOutput(); err != nil {
			return "", fmt.Errorf("couldn't get %s: %s", partyImage, scrub(firstLine(strings.TrimSpace(string(out)))))
		}
		o.r.Image = partyImage
		return partyImage, o.keep()
	}) && step("Starting it", func() (string, error) {
		if err := os.WriteFile(filepath.Join(dir, "compose.yaml"), []byte(relayCompose(o.r, relayProject(o.r), o.r.HostPort)), 0o644); err != nil {
			return "", err
		}
		if err := writeRelayEnv(o.r); err != nil {
			return "", err
		}
		_, err := composeLong(dir, "up", "-d")
		return "", err
	}) && step("Checking it answers", func() (string, error) {
		url, err := o.answers()
		if err != nil {
			return "", err
		}
		o.r.Status = ""
		return url, o.keep()
	})
}

// freeRelayPort is a free port for a relay on this computer, from 8787, that no other saved relay has.
func freeRelayPort() int {
	taken := map[int]bool{}
	list, _ := loadRelays()
	for _, r := range list {
		if r.Where == "docker" {
			taken[r.HostPort] = true
		}
	}
	for port := partyPort; port < partyPort+100; port++ {
		if !taken[port] && free(port) {
			return port
		}
	}
	return 0
}

// --- Another machine: its folder, to copy there.

func (o *relayOp) runElsewhere(step stepFn) bool {
	if o.what == "remove" {
		return step("Stopping it", func() (string, error) { // (it isn't here: forgotten; its folder stays)
			return "its folder stays: " + tildePath(o.r.Dir), saveRelay(o.r, true)
		})
	}
	return step("Writing its files", func() (string, error) {
		if o.what == "address" {
			o.r.URL = o.url
		}
		if o.r.URL != "" { // (none yet: its codes wait for it)
			url, _, err := relayAddress(o.r.URL)
			if err != nil {
				return "", err
			}
			o.r.URL = url
		}
		keys, err := readRelayKeys(o.r.Dir)
		if o.what == "add" || err != nil {
			keys = o.firstKey()
		}
		if err := writeRelayKeys(o.r.Dir, o.r, keys); err != nil {
			return "", err
		}
		if err := writeRelayEnv(o.r); err != nil {
			return "", err
		}
		if o.what == "add" { // (compose.yaml is the owner's once made: never written again)
			for name, body := range map[string]string{"compose.yaml": relayCompose(o.r, "", partyPort), "README.md": relayReadme(o.r)} {
				if err := os.WriteFile(filepath.Join(o.r.Dir, name), []byte(body), 0o644); err != nil {
					return "", err
				}
			}
		}
		o.r.Status = ""
		return tildePath(o.r.Dir), o.keep()
	})
}

// --- Keys: a server added or taken out (the relay reads them as it starts: it's restarted).

func (o *relayOp) addKey(step stepFn) bool {
	keys, err := readRelayKeys(o.r.Dir)
	if err != nil {
		keys = map[string]string{}
	}
	o.keyID = o.r.newKeyID(o.keyName)
	keys[o.keyID] = newPartyRelay(o.keyID, "").Secret
	o.r.Keys = append(o.r.Keys, relayKey{KeyID: o.keyID, Name: o.keyName, Added: time.Now()})
	return o.rewriteKeys(step, keys)
}

func (o *relayOp) dropKey(step stepFn) bool {
	keys, _ := readRelayKeys(o.r.Dir)
	o.gone = keys[o.keyID] // (a Worker is waited for until it refuses it)
	delete(keys, o.keyID)
	o.r.Keys = slices.DeleteFunc(o.r.Keys, func(k relayKey) bool { return k.KeyID == o.keyID })
	return o.rewriteKeys(step, keys)
}

func (o *relayOp) rewriteKeys(step stepFn, keys map[string]string) bool {
	if o.r.Where == "elsewhere" {
		return step("Writing its keys file", func() (string, error) {
			if err := writeRelayKeys(o.r.Dir, o.r, keys); err != nil {
				return "", err
			}
			return "copy it to that machine and restart the relay there", o.keep()
		})
	}
	if o.r.Where == "cloudflare" {
		return step("Giving it its keys", func() (string, error) {
			if err := writeRelayKeys(o.r.Dir, o.r, keys); err != nil {
				return "", err
			}
			if err := o.keep(); err != nil {
				return "", err
			}
			return o.cfKeys()
		}) && step("Checking it answers", o.cfAnswers)
	}
	return step("Restarting it", func() (string, error) {
		if err := writeRelayKeys(o.r.Dir, o.r, keys); err != nil {
			return "", err
		}
		if err := o.keep(); err != nil {
			return "", err
		}
		if o.r.Where == "kubernetes" {
			return "", o.kubeApply(true)
		}
		// (Made again: a file mounted into it keeps the old one through a plain restart.)
		_, err := composeLong(o.r.Dir, "up", "-d", "--force-recreate")
		return "", err
	}) && step("Checking it answers", o.answers)
}

// firstKey is a new relay's first server's key (the one it's made for), if any.
func (o *relayOp) firstKey() map[string]string {
	keys := map[string]string{}
	if o.what == "add" && o.keyName != "" {
		o.keyID = o.r.newKeyID(o.keyName)
		keys[o.keyID] = newPartyRelay(o.keyID, "").Secret
		o.r.Keys = []relayKey{{KeyID: o.keyID, Name: o.keyName, Added: time.Now()}}
	}
	return keys
}

// --- On Kubernetes: a Deployment and a Secret in a namespace of the cluster, on one node, on a port
// of that node (a Service would show the relay every caller as one), labelled as a relay's own.

func kubeRelayName(r savedRelay) string {
	name := "nightcap-relay-" + r.Slug
	if len(name) > 63 {
		name = strings.TrimRight(name[:63], "-")
	}
	return name
}

func kubeRelay(r savedRelay) string {
	keys, _ := os.ReadFile(relayKeysPath(r.Dir))
	name := kubeRelayName(r)
	var b strings.Builder
	w := func(format string, a ...any) { fmt.Fprintf(&b, format+"\n", a...) }
	labels := func(indent string) {
		w("%slabels:", indent)
		w("%s  app.kubernetes.io/instance: %s", indent, name)
		w("%s  app.kubernetes.io/part-of: nightcap-relay", indent)
		w("%s  app.kubernetes.io/component: relay", indent)
	}
	w("apiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\n  namespace: %s", name, r.Namespace)
	labels("  ")
	w("type: Opaque\nstringData:\n  keys: %s", q(strings.TrimSpace(string(keys))))
	w("---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: %s\n  namespace: %s", name, r.Namespace)
	labels("  ")
	w("spec:\n  replicas: 1\n  strategy: {type: Recreate}   # (one port on one node: the old copy goes first)")
	w("  selector:\n    matchLabels:\n      app.kubernetes.io/instance: %s", name)
	w("  template:\n    metadata:")
	labels("      ")
	w("    spec:")
	w("      nodeSelector: {kubernetes.io/hostname: %s}   # (its address is this node's)", q(r.Node))
	w("      automountServiceAccountToken: false   # (it never talks to the cluster)")
	w("      securityContext: {runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, runAsNonRoot: true}")
	w("      containers:\n        - name: relay\n          image: %s\n          imagePullPolicy: IfNotPresent", relayImage(r))
	w("          ports: [{containerPort: %d, hostPort: %d}]", partyPort, r.HostPort)
	w("          env:")
	w("            - {name: PORT, value: %s}", q(fmt.Sprint(partyPort)))
	w("            - {name: PARTY_HOST_KEYS_FILE, value: /etc/party/party_host_keys}")
	w("            - {name: PARTY_RELAY_ID, value: %s}", q(r.RelayID))
	w("            - {name: PARTY_NAME, value: %s}", q(r.Name))
	w("          readinessProbe: {httpGet: {path: /health, port: %d}, periodSeconds: 5}", partyPort)
	w("          volumeMounts: [{name: keys, mountPath: /etc/party, readOnly: true}]   # (not /run/secrets: Kubernetes' own is there)")
	w("      volumes:")
	w("        - name: keys")
	w("          secret: {secretName: %s, defaultMode: 0440, items: [{key: keys, path: party_host_keys}]}", name)
	return b.String()
}

// ourKubeRelay is whether the objects by the relay's name are its own (or there are none).
func ourKubeRelay(r savedRelay) bool {
	name := kubeRelayName(r)
	for _, kind := range []string{"deployment", "secret"} {
		owner, err := kubectlQuick(r.Context, "-n", r.Namespace, "get", kind+"/"+name, "--ignore-not-found", "-o", `jsonpath={.metadata.labels.app\.kubernetes\.io/part-of}`)
		if err != nil {
			return false
		}
		if o := strings.TrimSpace(owner); o != "" && o != "nightcap-relay" {
			return false
		}
	}
	return true
}

// kubeNodes is a cluster's nodes with a home network address: name and address.
func kubeNodes(kubeContext string) ([][2]string, error) {
	out, err := kubectlQuick(kubeContext, "get", "nodes", "-o", `jsonpath={range .items[*]}{.metadata.name}{" "}{.status.addresses[?(@.type=="InternalIP")].address}{"\n"}{end}`)
	if err != nil {
		return nil, err
	}
	var nodes [][2]string
	for _, l := range strings.Split(strings.TrimSpace(out), "\n") {
		f := strings.Fields(l)
		if len(f) < 2 {
			continue
		}
		if _, home, e := relayAddress("http://" + f[1]); e == nil && home {
			nodes = append(nodes, [2]string{f[0], f[1]})
		}
	}
	return nodes, nil
}

// kubeApply writes the relay's objects (its Secret made whole), and waits for it; [restart]: made
// again even if nothing else changed (its keys are read as it starts).
func (o *relayOp) kubeApply(restart bool) error {
	r := o.r
	ctx := context.Background()
	kc := func(args ...string) (string, error) {
		return kubectl(ctx, r.Context, append([]string{"-n", r.Namespace}, args...)...)
	}
	stdin := func(verb, yaml string) error {
		args := []string{"-n", r.Namespace, verb, "-f", "-"}
		if r.Context != "" {
			args = append([]string{"--context", r.Context}, args...)
		}
		cmd := exec.CommandContext(ctx, "kubectl", args...)
		cmd.Stdin = strings.NewReader(yaml)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("kubectl %s: %s", verb, scrub(firstLine(strings.TrimSpace(string(out)))))
		}
		return nil
	}
	name := kubeRelayName(r)
	secret, rest, _ := strings.Cut(kubeRelay(r), "---\n")
	if _, err := kc("delete", "secret", name, "--ignore-not-found"); err != nil {
		return err
	}
	if err := stdin("create", secret); err != nil {
		return err
	}
	if err := stdin("apply", rest); err != nil {
		return err
	}
	if restart {
		if _, err := kc("rollout", "restart", "deployment/"+name); err != nil {
			return err
		}
	}
	if _, err := kc("rollout", "status", "deployment/"+name, "--timeout", "3m"); err != nil {
		if out, _ := kc("get", "pod", "-l", "app.kubernetes.io/instance="+name, "-o", "jsonpath={.items[0].status.phase}"); strings.TrimSpace(out) == "Pending" {
			return fmt.Errorf("it's waiting for port %d on %s: something else may have it", r.HostPort, r.Node)
		}
		return err
	}
	return nil
}

func (o *relayOp) runKube(step stepFn) bool {
	ctx := context.Background()
	kc := func(args ...string) (string, error) {
		return kubectl(ctx, o.r.Context, append([]string{"-n", o.r.Namespace}, args...)...)
	}
	switch o.what {
	case "remove":
		return step("Stopping it", func() (string, error) {
			if ourKubeRelay(o.r) {
				if _, err := kc("delete", "deployment,secret", kubeRelayName(o.r), "--ignore-not-found"); err != nil {
					return "", err
				}
			}
			if o.r.MadeNamespace { // (made for it: gone with it, once nothing else is in it)
				for try := 0; try < 15; try++ {
					out, err := kc("get", "all,secret,configmap,pvc", "-o", "name")
					if err != nil {
						break
					}
					left := 0
					for _, l := range strings.Fields(out) {
						if l != "configmap/kube-root-ca.crt" && !strings.HasPrefix(l, "secret/default-token-") { // (Kubernetes' own)
							left++
						}
					}
					if left == 0 {
						_, _ = kubectlQuick(o.r.Context, "delete", "namespace", o.r.Namespace, "--wait=false")
						break
					}
					time.Sleep(2 * time.Second) // (its pod takes a moment to go)
				}
			}
			if err := saveRelay(o.r, true); err != nil {
				return "", err
			}
			return "", os.RemoveAll(o.r.Dir)
		})
	case "start":
		return step("Starting it", func() (string, error) {
			_, err := kc("scale", "deployment/"+kubeRelayName(o.r), "--replicas=1")
			return "", err
		}) && step("Checking it answers", o.answers)
	}
	return step("Getting the image", func() (string, error) {
		if !ourKubeRelay(o.r) {
			return "", fmt.Errorf("%s in %s isn't this relay's: not touched", kubeRelayName(o.r), o.r.Namespace)
		}
		// (Its namespace: made if it isn't there, marked as made for it.)
		if _, err := kubectlQuick(o.r.Context, "get", "namespace", o.r.Namespace); err != nil {
			if _, err := kubectlQuick(o.r.Context, "create", "namespace", o.r.Namespace); err != nil {
				return "", err
			}
			o.r.MadeNamespace = true
		}
		used, _ := kubectlQuick(o.r.Context, "get", "pods", "-A", "--field-selector", "spec.nodeName="+o.r.Node, "-o", "jsonpath={..hostPort}")
		taken := strings.Fields(used)
		for p := partyPort; p < partyPort+100 && o.r.HostPort == 0; p++ {
			if !slices.Contains(taken, fmt.Sprint(p)) {
				o.r.HostPort = p
			}
		}
		if o.r.HostPort == 0 {
			return "", errors.New("no free port for it on " + o.r.Node)
		}
		o.r.URL = fmt.Sprintf("http://%s:%d", o.ip, o.r.HostPort)
		o.r.Image = partyImage
		if err := writeRelayKeys(o.r.Dir, o.r, o.firstKey()); err != nil {
			return "", err
		}
		return partyImage, o.keep() // (saved before it's made: Remove finds it)
	}) && step("Starting it", func() (string, error) {
		return "", o.kubeApply(false)
	}) && step("Checking it answers", func() (string, error) {
		o.r.Status = ""
		if err := o.keep(); err != nil {
			return "", err
		}
		if url, err := o.answers(); err != nil { // (from here only: this computer may be away from that network)
			return o.r.URL + " (not reachable from this computer: check it from a TV)", nil
		} else {
			return url, nil
		}
	})
}

// rename gives the relay a new name (what TVs show choosing a relay; read as it starts: it's restarted).
func (o *relayOp) rename(step stepFn) bool {
	o.r.Name = o.name
	if o.r.Where == "elsewhere" {
		return step("Writing its files", func() (string, error) {
			if err := writeRelayEnv(o.r); err != nil {
				return "", err
			}
			return "copy relay.env to that machine and restart it there", o.keep()
		})
	}
	return step("Restarting it", func() (string, error) {
		if err := o.keep(); err != nil {
			return "", err
		}
		if o.r.Where == "kubernetes" {
			return "", o.kubeApply(true)
		}
		if err := writeRelayEnv(o.r); err != nil {
			return "", err
		}
		_, err := composeLong(o.r.Dir, "up", "-d", "--force-recreate")
		return "", err
	}) && step("Checking it answers", o.answers)
}

// update moves the relay to this tool's image (its keys, id and address kept: its codes too).
func (o *relayOp) update(step stepFn) bool {
	kube := o.r.Where == "kubernetes"
	return step("Getting the image", func() (string, error) {
		if kube { // (the cluster gets it as the relay restarts)
			if !ourKubeRelay(o.r) {
				return "", fmt.Errorf("%s in %s isn't this relay's: not touched", kubeRelayName(o.r), o.r.Namespace)
			}
			return partyImage, nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		if out, err := exec.CommandContext(ctx, "docker", "pull", "--quiet", partyImage).CombinedOutput(); err != nil {
			return "", fmt.Errorf("couldn't get %s: %s", partyImage, scrub(firstLine(strings.TrimSpace(string(out)))))
		}
		return partyImage, nil
	}) && step("Restarting it", func() (string, error) {
		o.r.Image = partyImage // (saved once it runs: a failed update is offered again)
		if kube {
			if err := o.kubeApply(false); err != nil { // (a new image: Kubernetes restarts it)
				return "", err
			}
			return "", o.keep()
		}
		if err := newComposeImage(o.r.Dir); err != nil { // (its image line only: the rest may be the owner's)
			return "", err
		}
		if err := writeRelayEnv(o.r); err != nil {
			return "", err
		}
		if _, err := composeLong(o.r.Dir, "up", "-d"); err != nil {
			return "", err
		}
		return "", o.keep()
	}) && step("Checking it answers", func() (string, error) {
		url, err := o.answers()
		if err != nil && kube { // (from here only: this computer may be away from that network)
			return o.r.URL + " (not reachable from this computer: check it from a TV)", nil
		}
		return url, err
	})
}

var composeImageLine = regexp.MustCompile(`(?m)^(\s*image:\s*)["']?[^\s"']*nightcap-party[^\s"']*["']?`)

// newComposeImage puts this tool's relay image in a relay's compose.yaml, changing nothing else in it
// (a tunnel or proxy the owner added there stays).
func newComposeImage(dir string) error {
	path := filepath.Join(dir, "compose.yaml")
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if !composeImageLine.Match(data) {
		return errors.New("its compose.yaml has no nightcap-party image: put " + partyImage + " in it yourself")
	}
	data = composeImageLine.ReplaceAll(data, []byte("${1}"+partyImage))
	return os.WriteFile(path, data, 0o644)
}

// changeAddress gives a relay here (or on Kubernetes, or Cloudflare) another address: one behind a
// tunnel or proxy, for friends far away. Saved even if it doesn't answer there yet (the tunnel may come
// next); never one where another relay answers.
func (o *relayOp) changeAddress(step stepFn) bool {
	return step("Checking it answers", func() (string, error) {
		id, err := partyInfo(o.url)
		if err == nil && id != o.r.RelayID {
			return "", errors.New("another relay answers at " + o.url)
		}
		o.r.URL = o.url
		if err != nil {
			o.warn = sentence(err.Error()) + " Check the tunnel or proxy points at it (it doesn't answer as this relay yet)."
			return "not yet", o.keep()
		}
		return o.url, o.keep()
	})
}

// relayName is a name as a relay may have it (at most 30 characters), or an error saying why not.
func relayName(text string) (string, error) {
	// (Control, invisible and direction-changing characters out, as the relay takes them out of what
	// it shows: the name here is the one TVs see.)
	text = strings.Map(func(r rune) rune {
		if unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp) {
			return -1
		}
		return r
	}, text)
	name := strings.Join(strings.Fields(text), " ")
	switch {
	case name == "":
		return "", errors.New("it needs a name")
	case len([]rune(name)) > 30:
		return "", errors.New("at most 30 characters")
	}
	return name, nil
}

// relayFolder is a relay's folder name, from its name: its own (one left from an earlier relay,
// forgotten with its files kept, is never taken).
func relayFolder(name string) string {
	base := pluginID(name)
	if base == "" {
		base = "relay"
	}
	slug := base
	for n := 2; ; n++ {
		if _, err := os.Stat(filepath.Join(relaysDir(), slug)); os.IsNotExist(err) {
			return slug
		}
		slug = fmt.Sprintf("%s-%d", base, n)
	}
}
