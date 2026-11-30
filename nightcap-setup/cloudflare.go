package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// A relay on Cloudflare: the relay's Worker (nightcap-party/relay/worker.ts, built into one file by
// cfrelay/build.sh) on the owner's own Cloudflare account, on the free plan, at a fixed
// https://<name>.<account>.workers.dev address: for friends anywhere, with no computer left on. It's
// put there with Cloudflare's own tool (wrangler, run with npx: Node.js is needed), signed in through
// the browser (wrangler login). Its id and name are the Worker's settings; the servers' keys are its
// secret, given on wrangler's input (never on a command line, nor in a file left behind).

var (
	//go:embed cfrelay/worker.js
	workerJS []byte
	//go:embed cfrelay/wrangler.toml
	workerConfig string
	//go:embed cfrelay/wrangler-version
	wranglerVersion string
)

var (
	tomlName    = regexp.MustCompile(`(?m)^name = .*$`)
	tomlMain    = regexp.MustCompile(`(?m)^main = .*$`)
	tomlRelayID = regexp.MustCompile(`(?m)^PARTY_RELAY_ID = .*$`)
	tomlParty   = regexp.MustCompile(`(?m)^PARTY_NAME = .*$`)
	workersDev  = regexp.MustCompile(`https://[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev`)
	termCodes   = regexp.MustCompile("\x1b\\[[0-9;]*[A-Za-z]")
)

// workerVersion is the Worker this tool carries, by its contents (a relay with another is offered
// Update).
func workerVersion() string {
	sum := sha256.Sum256(append(append([]byte{}, workerJS...), workerConfig...))
	return "cloudflare:" + hex.EncodeToString(sum[:6])
}

// workerName is a relay's Worker's name (the first part of its address): one of its own, numbered
// when the account has one by that name already.
func workerName(r savedRelay, n int) string {
	name := "nightcap-relay-" + r.Slug
	suffix := ""
	if n > 1 {
		suffix = fmt.Sprintf("-%d", n)
	}
	if len(name)+len(suffix) > 54 { // (a workers.dev label: 63 at most, with room to spare)
		name = strings.TrimRight(name[:54-len(suffix)], "-")
	}
	return name + suffix
}

// workerToml is the relay's Worker's settings: the relay's own (its rooms, limits and storage), named,
// with its id and name.
func workerToml(r savedRelay) (string, error) {
	// (The Worker's own name and main are above its first [section]; the bindings below have names too.)
	i := strings.Index(workerConfig, "\n[")
	if i < 0 {
		return "", errors.New("the relay's Cloudflare settings aren't as this tool knows them")
	}
	top, rest := workerConfig[:i], workerConfig[i:]
	for _, c := range []struct {
		text *string
		rule *regexp.Regexp
		line string
	}{
		{&top, tomlName, "name = " + q(r.Worker)},
		{&top, tomlMain, `main = "worker.js"`},
		{&rest, tomlRelayID, "PARTY_RELAY_ID = " + q(r.RelayID)},
		{&rest, tomlParty, "PARTY_NAME = " + q(r.Name)},
	} {
		if len(c.rule.FindAllStringIndex(*c.text, -1)) != 1 {
			return "", errors.New("the relay's Cloudflare settings aren't as this tool knows them (" + c.rule.String() + ")")
		}
		*c.text = c.rule.ReplaceAllLiteralString(*c.text, c.line)
	}
	return top + rest, nil
}

// wrangler runs Cloudflare's tool in a folder of its own (gone after), on [account]; [input] is what
// it reads (a secret). [ask]: it may talk to the person (signing in); else it asks nothing.
func wrangler(ctx context.Context, account string, files map[string][]byte, input string, ask bool, args ...string) (string, error) {
	dir, err := os.MkdirTemp("", "nightcap-relay-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), body, 0o600); err != nil {
			return "", err
		}
	}
	cmd := exec.CommandContext(ctx, "npx", append([]string{"--yes", "wrangler@" + strings.TrimSpace(wranglerVersion)}, args...)...)
	cmd.Dir = dir
	cmd.WaitDelay = 10 * time.Second // (past its time: npx stopped, and its output no longer waited for)
	cmd.Env = append(os.Environ(), "WRANGLER_SEND_METRICS=false", "NO_COLOR=1", "FORCE_COLOR=0", "npm_config_update_notifier=false")
	if !ask {
		cmd.Env = append(cmd.Env, "CI=1")
	}
	if account != "" {
		cmd.Env = append(cmd.Env, "CLOUDFLARE_ACCOUNT_ID="+account)
	}
	if input != "" {
		cmd.Stdin = strings.NewReader(input)
	}
	out, err := cmd.CombinedOutput()
	text := termCodes.ReplaceAllString(string(out), "")
	if err != nil {
		if ctx.Err() != nil {
			return text, errors.New("Cloudflare's tool took too long")
		}
		return text, wranglerError(text)
	}
	return text, nil
}

// wranglerError is what Cloudflare's tool said went wrong, in a line.
func wranglerError(out string) error {
	low := strings.ToLower(out)
	switch {
	case strings.Contains(low, "workers.dev subdomain"):
		return errors.New("your Cloudflare account has no workers.dev name yet: open dash.cloudflare.com, Workers & Pages, once to choose it, then try again")
	case strings.Contains(low, "not logged in") || strings.Contains(low, "authentication error") || strings.Contains(low, "code: 10000"):
		return errors.New("Cloudflare says you're signed out: sign in again with npx wrangler login, then try again")
	}
	lines := strings.Split(out, "\n")
	for i, l := range lines {
		if _, msg, ok := strings.Cut(l, "[ERROR]"); ok {
			msg = strings.TrimSpace(msg)
			if i+1 < len(lines) && strings.TrimSpace(lines[i+1]) != "" {
				msg += " " + strings.TrimSpace(lines[i+1])
			}
			return errors.New("Cloudflare: " + scrub(msg))
		}
	}
	if l := firstLine(strings.TrimSpace(out)); l != "" {
		return errors.New("Cloudflare's tool: " + scrub(l))
	}
	return errors.New("Cloudflare's tool failed")
}

type cfAccount struct{ ID, Name string }

// cfAccounts is the Cloudflare accounts this computer is signed in to (none: signed out).
func cfAccounts(ctx context.Context) ([]cfAccount, error) {
	out, err := wrangler(ctx, "", nil, "", false, "whoami", "--json")
	var who struct {
		LoggedIn bool `json:"loggedIn"`
		Accounts []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"accounts"`
	}
	start := strings.Index(out, "{") // (signed out: {"loggedIn":false}, and it exits 1)
	if start < 0 || json.Unmarshal([]byte(out[start:]), &who) != nil {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("Cloudflare's tool didn't say who's signed in")
	}
	if !who.LoggedIn {
		return nil, nil
	}
	var list []cfAccount
	for _, a := range who.Accounts {
		list = append(list, cfAccount{ID: a.ID, Name: plainText(a.Name)})
	}
	return list, nil
}

// cfSignIn signs this computer in to Cloudflare: wrangler opens the browser, and waits there.
func cfSignIn(ctx context.Context) error {
	_, err := wrangler(ctx, "", nil, "", true, "login")
	return err
}

// workerExists is whether the account has a Worker by [name].
func workerExists(ctx context.Context, account, name string) (bool, error) {
	out, err := wrangler(ctx, account, nil, "", false, "deployments", "list", "--name", name, "--json")
	if err == nil {
		return true, nil
	}
	if strings.Contains(out, "10007") || strings.Contains(strings.ToLower(out), "does not exist") {
		return false, nil
	}
	return false, err
}

// deployWorker puts the relay's Worker (this tool's) on its account, and says its address.
func deployWorker(ctx context.Context, r savedRelay) (string, error) {
	toml, err := workerToml(r)
	if err != nil {
		return "", err
	}
	out, err := wrangler(ctx, r.Account, map[string][]byte{"worker.js": workerJS, "wrangler.toml": []byte(toml)}, "", false, "deploy")
	if err != nil {
		return "", err
	}
	url := workersDev.FindString(out)
	if url == "" {
		return "", errors.New("Cloudflare didn't say the relay's address (has the account a workers.dev name? dash.cloudflare.com, Workers & Pages)")
	}
	return url, nil
}

// putWorkerKeys gives the relay's Worker the servers' keys (its secret), on wrangler's input.
func putWorkerKeys(ctx context.Context, r savedRelay, keys string) error {
	if keys == "" {
		_, err := wrangler(ctx, r.Account, nil, "", false, "secret", "delete", "PARTY_HOST_KEYS", "--name", r.Worker)
		if err != nil && strings.Contains(strings.ToLower(err.Error()), "not found") {
			return nil
		}
		return err
	}
	_, err := wrangler(ctx, r.Account, nil, keys, false, "secret", "put", "PARTY_HOST_KEYS", "--name", r.Worker)
	return err
}

// deleteWorker takes the relay's Worker off its account (one that's gone already: nothing to do).
func deleteWorker(ctx context.Context, r savedRelay) error {
	out, err := wrangler(ctx, r.Account, nil, "", false, "delete", r.Worker, "--force")
	if err != nil && (strings.Contains(out, "10007") || strings.Contains(strings.ToLower(out), "does not exist")) {
		return nil
	}
	return err
}

// --- The relay's steps on Cloudflare.

// cfTimeout: wrangler is fetched by npx the first time (a minute or two).
const cfTimeout = 5 * time.Minute

func (o *relayOp) runCloudflare(step stepFn) bool {
	ctx, cancel := context.WithTimeout(context.Background(), cfTimeout)
	defer cancel()
	switch o.what {
	case "remove":
		return step("Stopping it", func() (string, error) {
			if err := o.ownWorker(); err != nil {
				return "", err
			}
			if o.r.Worker != "" {
				if err := deleteWorker(ctx, o.r); err != nil {
					return "", err
				}
			}
			if err := saveRelay(o.r, true); err != nil {
				return "", err
			}
			return "", os.RemoveAll(o.r.Dir)
		})
	case "rename", "update":
		if o.what == "rename" {
			o.r.Name = o.name
		}
		return step("Sending it to Cloudflare", func() (string, error) {
			if err := o.ownWorker(); err != nil {
				return "", err
			}
			if _, err := deployWorker(ctx, o.r); err != nil {
				return "", err
			}
			o.r.Image = workerVersion()
			return "", o.keep()
		}) && step("Checking it answers", o.cfAnswers)
	}
	// Adding it: a Worker of its own, then its keys.
	return step("Sending it to Cloudflare", func() (string, error) {
		if o.r.Worker == "" {
			for n := 1; ; n++ {
				name := workerName(o.r, n)
				taken, err := workerExists(ctx, o.r.Account, name)
				if err != nil {
					return "", err
				}
				if !taken {
					o.r.Worker = name
					break
				}
				if n == 20 {
					return "", errors.New("your Cloudflare account has many Workers named like this one: rename it, and try again")
				}
			}
		}
		keys := o.firstKey()
		if old, err := readRelayKeys(o.r.Dir); err == nil && len(keys) == 0 { // (finishing one: its keys kept)
			keys = old
		}
		if err := writeRelayKeys(o.r.Dir, o.r, keys); err != nil {
			return "", err
		}
		if err := o.keep(); err != nil { // (saved before it's made: Remove finds it)
			return "", err
		}
		url, err := deployWorker(ctx, o.r)
		if err != nil {
			return "", err
		}
		o.r.URL, o.r.Image = url, workerVersion()
		return url, o.keep()
	}) && step("Giving it its keys", o.cfKeys) && step("Checking it answers", func() (string, error) {
		url, err := o.cfAnswers()
		if err != nil {
			return "", err
		}
		o.r.Status = ""
		return url, o.keep()
	})
}

// ownWorker: the relay's Worker is still its own, by what its workers.dev address answers (nothing,
// or this relay); anything else there (another relay, or not a relay: made since by someone else under
// that name) isn't touched.
func (o *relayOp) ownWorker() error {
	if o.r.Worker == "" {
		return nil
	}
	url := "https://" + o.r.Worker + "." + workersSubdomain(o.r.URL)
	if workersSubdomain(o.r.URL) == "" {
		url = o.r.URL
	}
	if url == "" {
		return nil
	}
	id, err := partyInfo(url)
	if err == nil && id != o.r.RelayID || err != nil && strings.Contains(err.Error(), "not a party relay") {
		return fmt.Errorf("the Worker %s on your Cloudflare account isn't this relay now: not touched", o.r.Worker)
	}
	return nil
}

// workersSubdomain is "<account>.workers.dev" from a workers.dev address ("" for another).
func workersSubdomain(url string) string {
	host := strings.TrimPrefix(url, "https://")
	if !strings.HasSuffix(host, ".workers.dev") {
		return ""
	}
	_, rest, _ := strings.Cut(host, ".")
	return rest
}

// cfKeys gives the Worker the keys in the relay's folder.
func (o *relayOp) cfKeys() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), cfTimeout)
	defer cancel()
	keys, err := os.ReadFile(relayKeysPath(o.r.Dir))
	if err != nil {
		return "", err
	}
	text := strings.TrimSpace(string(keys))
	if err := putWorkerKeys(ctx, o.r, text); err != nil {
		return "", err
	}
	// (A new secret takes a few seconds to reach Cloudflare's machines: waited for, until the relay
	// takes a ticket made with each key, as a server makes one, and refuses the one taken out; so a
	// code pasted now works.)
	// Asked about: the key added (or one left, after one's taken out) and the one taken out; at most two
	// a time, every 5 seconds (the relay answers 30 checks a minute from one address, TVs' included).
	all, _ := readRelayKeys(o.r.Dir)
	takes := o.keyID
	if _, ok := all[takes]; !ok {
		takes = ""
		for id := range all {
			takes = id
		}
	}
	for end, good := time.Now().Add(2*time.Minute), 0; ; time.Sleep(5 * time.Second) {
		ready, busy := true, false
		for _, k := range []struct {
			id, secret string
			taken      bool // (it must refuse it)
		}{{takes, all[takes], true}, {o.keyID, o.gone, false}} {
			if k.id == "" || k.secret == "" {
				continue
			}
			got := ticketCheck(o.r, k.id, k.secret)
			busy = busy || got == http.StatusTooManyRequests
			ready = ready && (got == http.StatusOK) == k.taken
		}
		switch {
		case busy: // (no answer: neither counted nor against)
		case ready:
			good++
		default:
			good = 0
		}
		if good == 3 { // (three in a row: Cloudflare's machines each catch up)
			return "", nil
		}
		if time.Now().After(end) {
			return "", errors.New("Cloudflare has its keys, but the relay doesn't use them yet: try again in a minute")
		}
	}
}

// ticketCheck asks the relay whether it takes a ticket made with a key, as a server makes one
// (relay/tickets.ts makeTicket), without using it up (GET /v1/check): 200 it does; 401 it doesn't
// know the key; 503 it has none.
func ticketCheck(r savedRelay, keyID, secret string) int {
	raw, err := base64.RawURLEncoding.DecodeString(secret)
	if err != nil {
		return 0
	}
	random := func() string {
		b := make([]byte, 16)
		_, _ = rand.Read(b)
		return hex.EncodeToString(b)
	}
	body := fmt.Sprintf("v1.%s.%s.%d.%s.%s", keyID, r.RelayID, time.Now().Add(time.Minute).UnixMilli(), random(), random())
	mac := hmac.New(sha256.New, raw)
	mac.Write([]byte(body))
	req, _ := http.NewRequest(http.MethodGet, strings.TrimRight(r.URL, "/")+"/v1/check", nil)
	req.Header.Set("Authorization", "Bearer "+body+"."+base64.RawURLEncoding.EncodeToString(mac.Sum(nil)))
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		return 0
	}
	resp.Body.Close()
	return resp.StatusCode
}

// cfAnswers waits for the Worker to answer as this relay, by its name (a new workers.dev address, or
// a new deploy, takes a few seconds to reach Cloudflare's machines).
func (o *relayOp) cfAnswers() (string, error) {
	var id, name string
	var err error
	for end, good := time.Now().Add(2*time.Minute), 0; time.Now().Before(end); time.Sleep(2 * time.Second) {
		if id, name, err = partyInfoNamed(o.r.URL); err == nil && id != o.r.RelayID {
			break
		}
		if good = map[bool]int{true: good + 1}[err == nil && name == o.r.Name]; good == 3 { // (three in a row)
			break
		}
		if err == nil && name != o.r.Name {
			err = errors.New("it still answers with its old name: try again in a minute")
		}
	}
	if err != nil {
		return "", err
	}
	if id != o.r.RelayID {
		return "", errors.New("another relay answers at " + o.r.URL)
	}
	return o.r.URL, nil
}

// signIn gets Cloudflare's tool and signs in (the browser opens, once), then knows the accounts.
func (o *relayOp) signIn(step stepFn) bool {
	return step("Getting Cloudflare's tool", func() (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), cfTimeout)
		defer cancel()
		out, err := wrangler(ctx, "", nil, "", false, "--version")
		return "wrangler " + firstLine(strings.TrimSpace(out)), err
	}) && step("Signing in to Cloudflare (your browser may open)", func() (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), cfTimeout)
		defer cancel()
		list, err := cfAccounts(ctx)
		if err == nil && len(list) == 0 {
			if err = cfSignIn(ctx); err == nil { // (in the browser: allow Wrangler there)
				list, err = cfAccounts(ctx)
			}
		}
		if err != nil {
			return "", err
		}
		if len(list) == 0 {
			return "", errors.New("Cloudflare didn't sign this computer in")
		}
		o.accounts = list
		return count(len(list), "account"), nil
	})
}
