package main

import (
	"errors"
	"fmt"
	"github.com/charmbracelet/lipgloss"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	tea "github.com/charmbracelet/bubbletea"
)

// The relay screens, from Manage: adding a relay (where; [its address / which address / which
// computer]; which server it's for; its steps; that server's code), and a relay's own page (its
// servers, each with its code; add a server; start it; fix or change its address; remove it).

type relayStage int

const (
	rsList relayStage = iota
	rsWhere
	rsIP
	rsNode
	rsNamespace
	rsAddress
	rsName
	rsKeyName
	rsRun
	rsCode
	rsOne
	rsKey
	rsPickKey
	rsConfirm
	rsAccount
)

type relayScreen struct {
	stage   relayStage
	r       savedRelay
	adding  bool // a new relay (its first server is asked before it's made)
	list    choices
	field   *field
	op      *relayOp
	pending *relayOp // made once its server is chosen
	steps   []deployStep
	out     chan pluginMsg
	ended   bool
	err     error
	key     relayKey // the server whose code is shown
	show    bool
	state   string // its state, looked at on opening ("running", "stopped"…)
	confirm string // what Confirm does: "unkey" or "remove"
	keyDo   string // what a picked key is for: "copy", "show", "rename" or "unkey"
	note    string
	spin    string
}

type relayMsg pluginMsg

// newRelayList is the Watch parties screen: its relays, and Add a relay.
func newRelayList() relayScreen {
	s := relayScreen{}
	s.toList("")
	return s
}

func (s *relayScreen) toList(note string) {
	s.stage, s.note, s.err, s.adding = rsList, note, nil, false
	list, _ := loadRelays()
	cursor := s.list.cursor
	s.list = choices{}
	for _, r := range list {
		s.list.opts = append(s.list.opts, option{value: "relay:" + r.Dir, title: "🎉 " + r.Name, desc: relayLine(r, relayState(r))})
	}
	s.list.opts = append(s.list.opts, option{value: "+relay", title: "Add a relay", desc: "On Cloudflare (free), on this computer, on Kubernetes, or on another machine."})
	s.list.cursor = min(cursor, len(s.list.opts)-1)
}

// relayLine is a relay in a line: its state, where it's reached, its keys.
func relayLine(r savedRelay, state string) string {
	mark := good.Render("● " + state)
	switch {
	case r.Status == settingUp:
		return accent.Render("◐ making it didn't finish") + muted.Render("  ·  open it to remove it")
	case r.Where == "elsewhere":
		mark = muted.Render("○ on another machine")
	case state != "running":
		mark = bad.Render("● " + state)
	}
	keys := count(len(r.Keys), "key")
	if r.outdated() {
		keys += "  ·  update it"
	}
	return mark + muted.Render("  ·  "+orDefault(r.URL, "no address yet")+"  ·  "+keys)
}

func newRelayScreen(r savedRelay) relayScreen {
	s := relayScreen{r: freshRelay(r)}
	s.toOne("")
	return s
}

func newRelayAdd() relayScreen {
	s := relayScreen{adding: true}
	s.toWhere()
	return s
}

func (s *relayScreen) toWhere() {
	s.stage = rsWhere
	// (Cloudflare first: a party is mostly with friends elsewhere, and a relay at home reaches only the
	// TVs in it.)
	cloud := option{value: "cloudflare", title: "On Cloudflare", badge: "Recommended", desc: "Free, always on, for friends anywhere. You sign in to Cloudflare."}
	if !hasTool("npx") {
		cloud.why, cloud.badge = "Needs Node.js (nodejs.org): Cloudflare's tool runs on it.", ""
	}
	here := option{value: "docker", title: "On this computer", desc: "In Docker. Free. For TVs on your home network only."}
	switch {
	case !hasTool("docker"):
		here.why = "Docker isn't on this computer."
	case !localDocker():
		here.why = "Docker isn't on this computer (DOCKER_HOST)."
	case len(homeAddresses()) == 0:
		here.why = "This computer isn't on a home network."
	}
	kube := option{value: "kubernetes", title: "On Kubernetes", desc: "On your cluster, on one of its computers."}
	if !hasTool("kubectl") {
		kube.why = "kubectl isn't on this computer."
	}
	s.list = choices{opts: []option{cloud, here, kube,
		{value: "elsewhere", title: "On another machine", desc: "Get its files, and run it there yourself."}}}
	s.list.usable()
}

// nextKeyName is a new key's name on a relay: Key 1, Key 2…
func nextKeyName(r savedRelay) string {
	for n := 1; ; n++ {
		name := fmt.Sprintf("Key %d", n)
		if !slices.ContainsFunc(r.Keys, func(k relayKey) bool { return k.Name == name }) {
			return name
		}
	}
}

func (s *relayScreen) toOne(note string) {
	s.r, s.stage, s.err, s.note, s.show, s.adding = freshRelay(s.r), rsOne, nil, note, false, false
	s.state = relayState(s.r)
	var opts []option
	noAddr := s.r.URL == ""
	if s.r.Where == "cloudflare" && s.r.Status == settingUp { // (nothing else works on it until it's made)
		s.list = choices{opts: []option{{value: "finish", title: "Finish making it", desc: "On Cloudflare, with its keys."},
			{value: "remove", title: "Remove the relay", desc: "Delete it."}}}
		return
	}
	if s.r.Where == "elsewhere" && noAddr {
		opts = append(opts, option{value: "address", title: "Set its address", desc: "Where TVs reach it, once it runs: its codes need it."})
	}
	if s.r.Where == "docker" && strings.HasPrefix(s.r.URL, "http://") { // (an https:// one is the owner's: kept)
		host := strings.TrimPrefix(s.r.URL, "http://")
		if i := strings.LastIndex(host, ":"); i > 0 && !stillHere(host[:i]) {
			opts = append(opts, option{value: "fix", title: "Fix its address", desc: "This computer's changed: new codes to paste."})
		}
	}
	if s.r.outdated() {
		to := "To relay " + partyVersion()
		if s.r.Where == "cloudflare" {
			to = "To the newest relay"
		}
		opts = append(opts, option{value: "update", title: "Update it", badge: "New", desc: to + ", which servers need (a restart: parties going on end)."})
	}
	copyCode := option{value: "copy", title: "Copy a code", desc: "To paste on a server's owner page: that server uses this relay."}
	if noAddr {
		copyCode.why = "Set its address first: a code tells servers where it is."
	}
	showCode := option{value: "showcode", title: "Show a code", desc: "On the screen."}
	if s.show {
		showCode = option{value: "hidecode", title: "Hide the code", desc: "Take it off the screen."}
	}
	if noAddr {
		showCode.why = copyCode.why
	}
	opts = append(opts, copyCode, showCode, option{value: "add", title: "Add a key", desc: "For one more server (a restart: parties going on end)."})
	if (s.r.Where == "docker" || s.r.Where == "kubernetes") && s.r.Status != settingUp && s.state != "running" {
		opts = append(opts, option{value: "start", title: "Start it", desc: "Bring it back."})
	}
	if len(s.r.Keys) > 0 {
		opts = append(opts, option{value: "unkey", title: "Take out a key", desc: "Its server stops starting parties here."})
	}
	if len(s.r.Keys) > 0 {
		opts = append(opts, option{value: "renamekey", title: "Rename a key", desc: "Say whose it is, e.g. Home server."})
	}
	opts = append(opts, option{value: "rename", title: "Rename it", desc: "What TVs show choosing a relay."})
	if !noAddr && s.r.Status != settingUp {
		opts = append(opts, option{value: "address", title: "Change its address", desc: "Behind a tunnel or proxy, for friends far away: its https:// address. New codes to paste."})
	}
	opts = append(opts, option{value: "remove", title: "Remove the relay", desc: "Stop it and delete it."})
	cursor := s.list.cursor
	if note != "" {
		cursor = 0 // (after a change: from the top)
	}
	s.list = choices{opts: opts}
	s.list.cursor = min(cursor, len(opts)-1)
	s.list.usable()
}

// pickKey: which key (when there's more than one), for copying, showing or taking out its code.
func (s *relayScreen) pickKey(do string) tea.Cmd {
	s.keyDo = do
	if len(s.r.Keys) == 1 {
		return s.withPicked(s.r.Keys[0])
	}
	s.stage, s.list = rsPickKey, choices{}
	for _, k := range s.r.Keys {
		s.list.opts = append(s.list.opts, option{value: "k:" + k.KeyID, title: k.Name})
	}
	return nil
}

func (s *relayScreen) withPicked(k relayKey) tea.Cmd {
	s.key = k
	switch s.keyDo {
	case "copy":
		code, err := s.r.codeFor(k.KeyID)
		if err == nil {
			err = copyToClipboard(code)
		}
		s.toOne("")
		if err != nil {
			s.note = "Couldn't copy " + k.Name + "'s code: " + err.Error() + ". Show it, and copy it from the screen (without the frame's edges)."
		} else {
			s.note = "Copied " + k.Name + "'s code. Paste it on a server's owner page, under Watch parties."
		}
		s.show = false
	case "show":
		s.toOne("")
		s.key, s.show = k, true
		s.toOneKeep()
	case "rename":
		s.toField(rsKeyName, "Name", "e.g. Home server")
		s.field.input.SetValue(k.Name)
		s.field.input.CursorEnd()
	case "unkey":
		s.stage, s.confirm = rsConfirm, "unkey"
		s.list = choices{opts: []option{{value: "really", title: "Take out " + k.Name}, {value: "keep", title: "Keep it"}}}
	}
	return nil
}

// relayState is a relay's state, quickly ("" when it isn't looked at: on another machine).
func relayState(r savedRelay) string {
	switch r.Where {
	case "docker":
		out, err := composeFor(10*time.Second, r.Dir, "ps", "--status", "running", "-q")
		if err != nil {
			return "not reachable"
		}
		if strings.TrimSpace(out) == "" {
			return "stopped"
		}
		return "running"
	case "cloudflare":
		if r.URL == "" {
			return "not made"
		}
		if id, err := partyInfo(r.URL); err != nil || id != r.RelayID {
			return "not answering"
		}
		return "running"
	case "kubernetes":
		out, err := kubectlQuick(r.Context, "-n", r.Namespace, "get", "deployment/"+kubeRelayName(r), "-o", "jsonpath={.status.readyReplicas}")
		if err != nil {
			return "not reachable"
		}
		if strings.TrimSpace(out) == "" || strings.TrimSpace(out) == "0" {
			return "stopped"
		}
		return "running"
	}
	return ""
}

func (s *relayScreen) toKey(k relayKey) {
	s.stage, s.key, s.show = rsKey, k, false
	s.list = choices{opts: []option{
		{value: "copy", title: "Copy its code", desc: "To the clipboard, to paste on a server's owner page."},
		{value: "show", title: "Show its code", desc: "On the screen."},
		{value: "unkey", title: "Take it out", desc: "Its code stops working (a restart: parties going on end)."},
	}}
}

func (s *relayScreen) toField(stage relayStage, label, placeholder string) {
	s.stage = stage
	s.field = newText(label, "", "", placeholder, false)
	s.field.input.Focus()
}

func (s *relayScreen) run(op *relayOp) tea.Cmd {
	s.op, s.stage, s.err, s.ended = op, rsRun, nil, false
	s.steps = nil
	for _, t := range op.steps() {
		s.steps = append(s.steps, deployStep{title: t})
	}
	s.out = make(chan pluginMsg, 16)
	out := s.out
	go func() {
		n := 0
		ok := op.run(func(title string, fn func() (string, error)) bool {
			i := n
			n++
			out <- pluginMsg{step: i, state: running}
			note, err := fn()
			if err != nil {
				out <- pluginMsg{step: i, state: failed, err: err}
				return false
			}
			out <- pluginMsg{step: i, state: done, note: note}
			return true
		})
		out <- pluginMsg{step: -1, end: ok}
	}()
	return s.listen()
}

func (s relayScreen) listen() tea.Cmd {
	out := s.out
	return func() tea.Msg { return relayMsg(<-out) }
}

// update handles a key or a step's news; leave says Esc went back past the start.
func (s *relayScreen) update(msg tea.Msg) (tea.Cmd, bool) {
	switch msg := msg.(type) {
	case relayMsg:
		if msg.step >= 0 && msg.step < len(s.steps) {
			s.steps[msg.step].state, s.steps[msg.step].note = msg.state, msg.note
			if msg.err != nil {
				s.err = msg.err
			}
			return s.listen(), false
		}
		s.ended = true
		s.r = freshRelay(s.op.r)
		switch {
		case msg.end && s.op.what == "signin":
			if len(s.op.accounts) == 1 {
				return s.choose("acct:" + s.op.accounts[0].ID), false
			}
			s.stage, s.list = rsAccount, choices{}
			for _, a := range s.op.accounts {
				s.list.opts = append(s.list.opts, option{value: "acct:" + a.ID, title: orDefault(a.Name, a.ID)})
			}
		case !msg.end:
			s.list = choices{opts: []option{{value: "again", title: "Try again"}, {value: "back", title: "Go back"}}}
		case s.op.what == "remove":
			s.toList("Removed.")
		case s.op.what == "add" && s.r.URL == "":
			s.toOne("Made. Copy " + tildePath(s.r.Dir) + " to that machine and start it; then set its address here, for its codes.")
		case s.op.what == "key" || s.op.what == "add" && s.op.keyID != "":
			for _, k := range s.r.Keys {
				if k.KeyID == s.op.keyID {
					s.key = k
				}
			}
			s.stage, s.show = rsCode, true
			s.list = choices{opts: []option{{value: "copy", title: "Copy it", desc: "To the clipboard, to paste on its owner page."}, {value: "done", title: "Done"}}}
		case s.op.what == "unkey":
			s.toOne("Taken out.")
		case s.op.what == "update":
			s.toOne("Updated. Its codes are the same: paste one again where a server refused it.")
		case s.op.what == "address":
			s.toOne("New codes to paste: copy a code to each server's owner page.")
			if s.op.warn != "" {
				s.note = s.op.warn + " " + s.note
			}
		case s.op.what == "rename":
			s.toOne("Renamed. Its codes show the new name: paste them again to show it on TVs.")
		default:
			s.toOne("Done. Paste each server's new code on its owner page.")
			if s.op.what == "start" {
				s.note = "Started."
			}
		}
		return nil, false
	case tea.KeyMsg:
		return s.keyPress(msg)
	}
	return nil, false
}

func (s *relayScreen) keyPress(msg tea.KeyMsg) (tea.Cmd, bool) {
	k := msg.String()
	if s.stage == rsAddress || s.stage == rsNamespace || s.stage == rsName || s.stage == rsKeyName {
		switch k {
		case "esc":
			if s.adding {
				s.toWhere()
			} else {
				s.toOne("")
			}
			return nil, false
		case "enter":
			return s.fieldDone(), false
		}
		var cmd tea.Cmd
		s.field.input, cmd = s.field.input.Update(msg)
		s.field.status = ""
		return cmd, false
	}
	if s.stage == rsRun && !s.ended {
		return nil, false
	}
	switch k {
	case "up", "k":
		s.list.move(-1)
	case "down", "j", "tab":
		s.list.move(1)
	case "esc":
		switch {
		case s.stage == rsList:
			return nil, true
		case s.stage == rsOne, s.stage == rsWhere:
			s.toList("")
		case s.stage == rsPickKey:
			s.toOne("")
		case s.adding && (s.stage == rsIP || s.stage == rsNode || s.stage == rsAccount):
			s.toWhere()
		case s.adding:
			return nil, true
		case s.stage == rsConfirm && s.confirm == "unkey":
			s.toKey(s.key)
		default:
			s.toOne("")
		}
	case "enter":
		o, ok := s.list.chosen()
		if !ok {
			return nil, false
		}
		return s.choose(o.value), false
	}
	return nil, false
}

// fieldDone: an answer typed in.
func (s *relayScreen) fieldDone() tea.Cmd {
	v := s.field.value()
	switch s.stage {
	case rsAddress:
		url, _, err := relayAddress(v)
		if err != nil {
			s.field.status, s.field.statusKind = sentence(err.Error()), -1
			return nil
		}
		if !s.adding {
			return s.run(&relayOp{what: "address", r: s.r, url: url})
		}
		s.r.URL = url
		s.pending = &relayOp{what: "add", r: s.r}
		return s.withKey("Key 1")
	case rsKeyName:
		name, err := relayName(v)
		if err != nil {
			s.field.status, s.field.statusKind = sentence(err.Error()), -1
			return nil
		}
		for _, k := range s.r.Keys {
			if k.Name == name && k.KeyID != s.key.KeyID {
				s.field.status, s.field.statusKind = "Another key has that name.", -1
				return nil
			}
		}
		if s.key.KeyID == "" { // (a new key)
			return s.withKey(name)
		}
		for i := range s.r.Keys { // (a label here only: the relay doesn't use it, nothing restarts)
			if s.r.Keys[i].KeyID == s.key.KeyID {
				s.r.Keys[i].Name = name
			}
		}
		if err := saveRelay(s.r, false); err != nil {
			s.field.status, s.field.statusKind = sentence(err.Error()), -1
			return nil
		}
		s.toOne("Renamed it " + name + ".")
		return nil
	case rsName:
		name, err := relayName(v)
		if err != nil {
			s.field.status, s.field.statusKind = sentence(err.Error()), -1
			return nil
		}
		if !s.adding {
			return s.run(&relayOp{what: "rename", r: s.r, name: name})
		}
		s.pending.r.Name = name
		s.pending.r.Slug = relayFolder(name) // (its folder named after it)
		s.pending.r.Dir = filepath.Join(relaysDir(), s.pending.r.Slug)
		return s.run(s.pending)
	case rsNamespace:
		if !namespaceName.MatchString(v) {
			s.field.status, s.field.statusKind = "Lowercase letters, digits and dashes.", -1
			return nil
		}
		s.r.Namespace = v
		s.pending = &relayOp{what: "add", r: s.r, ip: s.pending.ip}
		return s.withKey("Key 1")
	}
	return nil
}

// withKey: a new relay (its name asked first) made with its first key, or a key added to this one.
func (s *relayScreen) withKey(name string) tea.Cmd {
	if s.adding {
		s.pending.keyName = name
		s.toField(rsName, "Name", "e.g. Home relay")
		s.field.input.SetValue(s.pending.r.Name)
		s.field.input.CursorEnd()
		return nil
	}
	return s.run(&relayOp{what: "key", r: s.r, keyName: name})
}

func (s *relayScreen) choose(v string) tea.Cmd {
	switch {
	case v == "docker":
		s.r = newRelay("docker")
		ips := homeAddresses()
		if len(ips) > 1 {
			s.stage, s.list = rsIP, choices{}
			for _, ip := range ips {
				s.list.opts = append(s.list.opts, option{value: "ip:" + ip, title: ip})
			}
			return nil
		}
		s.pending = &relayOp{what: "add", r: s.r, ip: ips[0]}
		return s.withKey("Key 1")
	case strings.HasPrefix(v, "ip:"):
		s.pending = &relayOp{what: "add", r: s.r, ip: strings.TrimPrefix(v, "ip:")}
		return s.withKey("Key 1")
	case v == "kubernetes":
		s.r = newRelay("kubernetes")
		ctx, _ := kubectlQuick("", "config", "current-context")
		s.r.Context = strings.TrimSpace(ctx)
		nodes, err := kubeNodes(s.r.Context)
		if err != nil || len(nodes) == 0 {
			s.note = "Its cluster has no computer on a home network address: TVs couldn't reach a relay there."
			return nil
		}
		if len(nodes) > 1 {
			s.stage, s.list = rsNode, choices{}
			for _, n := range nodes {
				s.list.opts = append(s.list.opts, option{value: "n:" + n[0] + " " + n[1], title: n[0], desc: n[1]})
			}
			return nil
		}
		return s.choose("n:" + nodes[0][0] + " " + nodes[0][1])
	case strings.HasPrefix(v, "n:"):
		node, ip, _ := strings.Cut(strings.TrimPrefix(v, "n:"), " ")
		s.r.Node = node
		s.pending = &relayOp{what: "add", r: s.r, ip: ip}
		s.toField(rsNamespace, "Namespace", "nightcap")
		s.field.input.SetValue("nightcap")
		s.field.input.CursorEnd()
	case v == "cloudflare": // (signed in first: its account is asked, if there's more than one)
		s.r = newRelay("cloudflare")
		return s.run(&relayOp{what: "signin", r: s.r})
	case strings.HasPrefix(v, "acct:"):
		s.r.Account = strings.TrimPrefix(v, "acct:")
		s.pending = &relayOp{what: "add", r: s.r}
		return s.withKey("Key 1")
	case v == "elsewhere": // (no address asked: it's set later, once it's known)
		s.r = newRelay("elsewhere")
		s.pending = &relayOp{what: "add", r: s.r}
		return s.withKey("Key 1")
	case strings.HasPrefix(v, "k:"):
		for _, k := range s.r.Keys {
			if "k:"+k.KeyID == v {
				return s.withPicked(k)
			}
		}
	case strings.HasPrefix(v, "relay:"):
		s.r = savedRelay{Dir: strings.TrimPrefix(v, "relay:")}
		s.toOne("")
	case v == "+relay":
		s.adding = true
		s.toWhere()
	case v == "copy" && s.stage == rsOne:
		return s.pickKey("copy")
	case v == "unkey" && s.stage == rsOne:
		return s.pickKey("unkey")
	case v == "showcode":
		return s.pickKey("show")
	case v == "renamekey":
		return s.pickKey("rename")
	case v == "hidecode":
		s.show = false
		s.toOneKeep()
	case v == "copy":
		code, err := s.r.codeFor(s.key.KeyID)
		if err == nil {
			err = copyToClipboard(code)
		}
		if err != nil {
			s.note = "Couldn't copy it: " + err.Error() + ". Show it, and copy it from the screen (without the frame's edges)."
		} else {
			s.note = "Copied. Paste it on the server's owner page, under Watch parties."
		}
	case v == "show":
		s.show = !s.show
		if s.show {
			s.list.opts[1] = option{value: "show", title: "Hide its code", desc: "Take it off the screen."}
		} else {
			s.list.opts[1] = option{value: "show", title: "Show its code", desc: "On the screen."}
		}
	case v == "add":
		s.key = relayKey{}
		s.toField(rsKeyName, "Name", "e.g. Home server")
		s.field.input.SetValue(nextKeyName(s.r))
		s.field.input.CursorEnd()
	case v == "start":
		return s.run(&relayOp{what: "start", r: s.r})
	case v == "update":
		return s.run(&relayOp{what: "update", r: s.r})
	case v == "finish":
		return s.run(&relayOp{what: "add", r: s.r})
	case v == "fix":
		ips := homeAddresses()
		if len(ips) == 0 {
			s.note = "This computer isn't on a home network now."
			return nil
		}
		return s.run(&relayOp{what: "fix", r: s.r, ip: ips[0]})
	case v == "address":
		s.toField(rsAddress, "Address", "https://party.example.com or http://192.168.1.50:8787")
	case v == "rename":
		s.toField(rsName, "Name", "e.g. Home relay")
		s.field.input.SetValue(s.r.Name)
		s.field.input.CursorEnd()
	case v == "unkey", v == "remove":
		s.stage, s.confirm = rsConfirm, v
		title := "Take it out"
		if v == "remove" {
			title = "Remove the relay"
		}
		s.list = choices{opts: []option{{value: "really", title: title}, {value: "keep", title: "Keep it"}}}
	case v == "really":
		if s.confirm == "unkey" {
			return s.run(&relayOp{what: "unkey", r: s.r, keyID: s.key.KeyID})
		}
		return s.run(&relayOp{what: "remove", r: s.r})
	case v == "keep":
		if s.confirm == "unkey" {
			s.toKey(s.key)
		} else {
			s.toOne("")
		}
	case v == "again":
		return s.run(s.op)
	case v == "back", v == "done":
		if relaySaved(s.r) {
			s.toOne("")
		} else {
			s.toList("")
		}
	}
	return nil
}

// codeBlock is a server's connection code, wrapped with nothing around it (a copy of it, line breaks
// and all, is what the owner page reads).
func (s relayScreen) codeBlock(width int) string {
	code, err := s.r.codeFor(s.key.KeyID)
	if err != nil {
		return note(width, bad.Render("✗ "), sentence(err.Error()))
	}
	w := max(width-4, 20)
	var lines []string
	for len(code) > w {
		lines = append(lines, "  "+accent.Render(code[:w]))
		code = code[w:]
	}
	return strings.Join(append(lines, "  "+accent.Render(code)), "\n")
}

func (s relayScreen) View(width int) string {
	var b strings.Builder
	switch s.stage {
	case rsList:
		b.WriteString(heading("Watch parties 🎉", "Relays keep friends' TVs in step while you watch together. No video goes through them."))
		b.WriteString(s.list.view(width))
		if s.note != "" {
			b.WriteString("\n\n" + note(width, good.Render("✓ "), s.note))
		}
	case rsPickKey:
		b.WriteString(heading("Which key?", "Each key's code links one server."))
		b.WriteString(s.list.view(width))
	case rsWhere:
		b.WriteString(heading("Where should the relay run?", "Friends watch together: it keeps their TVs in step. No video goes through it."))
		b.WriteString(s.list.view(width))
	case rsIP:
		b.WriteString(heading("Which address?", "This computer has more than one on your home network. TVs use this one."))
		b.WriteString(s.list.view(width))
	case rsNode:
		b.WriteString(heading("Which computer?", "The relay runs on one of the cluster's computers, at its address."))
		b.WriteString(s.list.view(width))
	case rsAccount:
		b.WriteString(heading("Which Cloudflare account?", "You're signed in to more than one. The relay runs on this one's free plan."))
		b.WriteString(s.list.view(width))
	case rsNamespace:
		b.WriteString(heading("Which namespace?", "Made for it if it isn't there."))
		b.WriteString(s.field.alone(width))
	case rsKeyName:
		title := "Name the new key"
		if s.key.KeyID != "" {
			title = "Rename " + s.key.Name
		}
		b.WriteString(heading(title, "Say whose it is, so you know later. Only you see it."))
		b.WriteString(s.field.alone(width))
	case rsName:
		b.WriteString(heading("Name it", "What TVs show when choosing a relay. Not your full name."))
		b.WriteString(s.field.alone(width))
	case rsAddress:
		sub := "Where TVs will reach it: https:// with a public name, or http:// on a home network."
		if s.r.Where == "docker" {
			sub += " Behind a tunnel: its compose.yaml (" + tildePath(s.r.Dir) + ") is yours to add it to, and kept through updates."
		}
		b.WriteString(heading("Its address", sub))
		b.WriteString(s.field.alone(width))
	case rsRun:
		title := map[string]string{"signin": "Signing in to Cloudflare", "add": "Making the relay", "key": "Adding a key", "rename": "Renaming it", "unkey": "Taking it out", "start": "Starting it", "update": "Updating it",
			"fix": "Fixing its address", "address": "Changing its address", "remove": "Removing the relay"}[s.op.what]
		b.WriteString(heading(title, ""))
		for _, st := range s.steps {
			mark := muted.Render("·")
			switch st.state {
			case running:
				mark = s.spin
			case done:
				mark = good.Render("✓")
			case failed:
				mark = bad.Render("✗")
			}
			line := "  " + mark + " " + plain.Render(st.title)
			if st.note != "" && st.state == done {
				line += muted.Render("  " + st.note)
			}
			b.WriteString(line + "\n")
		}
		if s.err != nil && s.ended {
			b.WriteString("\n" + note(width, bad.Render("✗ "), sentence(s.err.Error())) + "\n\n" + s.list.view(width))
		}
	case rsCode:
		sub := "On a server's owner page, open Watch parties and paste this: that server uses this relay. Keep it private: it holds the key."
		if s.r.Where == "elsewhere" {
			sub = "Copy " + tildePath(s.r.Dir) + " to that machine and start it there first (again, after a change). " + sub
		}
		if strings.HasPrefix(s.r.URL, "http://") {
			sub += " Only TVs on that home network can use it."
		}
		b.WriteString(heading(s.r.Name+" · "+s.key.Name, sub))
		b.WriteString(s.codeBlock(width) + "\n\n" + s.list.view(width))
	case rsOne:
		return s.pageView(width)
	case rsKey:
		b.WriteString(heading(s.key.Name, "On "+s.r.Name+"."))
		if s.show {
			b.WriteString(s.codeBlock(width) + "\n\n")
		}
		b.WriteString(s.list.view(width))
	case rsConfirm:
		n := len(s.r.Keys)
		sub := fmt.Sprintf("It restarts: parties going on now on this relay end (all %d keys). The server using this key stops starting parties on it.", n)
		if s.confirm == "remove" {
			sub = "Parties going on now on it end. Turn watch parties off on each server's owner page too."
			if s.r.Where == "elsewhere" {
				sub = "The tool forgets it; its folder stays. Stop it on its machine yourself."
			}
			if s.r.Where == "cloudflare" {
				sub = "Its Worker is deleted from your Cloudflare account, and parties going on now on it end. Turn watch parties off on each server's owner page too."
			}
		}
		b.WriteString(heading(s.list.opts[0].title+"?", sub))
		b.WriteString(s.list.view(width))
	}
	if s.note != "" && s.stage != rsRun && s.stage != rsOne && s.stage != rsList {
		mark := good.Render("✓ ")
		if strings.Contains(s.note, "isn't") || strings.Contains(strings.ToLower(s.note), "couldn't") || strings.Contains(s.note, "no computer") {
			mark = bad.Render("✗ ")
		}
		b.WriteString("\n\n" + note(width, mark, s.note))
	}
	return b.String()
}

func (s relayScreen) keys() []key {
	switch {
	case s.stage == rsAddress || s.stage == rsNamespace || s.stage == rsName || s.stage == rsKeyName:
		return []key{{"enter", "next"}, {"esc", "back"}}
	case s.stage == rsRun && !s.ended:
		return []key{{"ctrl+c", "quit"}}
	}
	return []key{{"↑↓", "move"}, {"enter", "choose"}, {"esc", "back"}}
}

// sentence is an error as a sentence: a capital first letter, a full stop.
func sentence(s string) string {
	if s == "" {
		return s
	}
	s = strings.ToUpper(s[:1]) + s[1:]
	if !strings.HasSuffix(s, ".") && !strings.HasSuffix(s, ")") {
		s += "."
	}
	return s
}

// relaySaved is whether a relay is on the list.
func relaySaved(r savedRelay) bool {
	list, _ := loadRelays()
	for _, x := range list {
		if x.Dir == r.Dir && r.Dir != "" {
			return true
		}
	}
	return false
}

func hasTool(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

// copyToClipboard puts text on this computer's clipboard (macOS, Linux with wl-copy or xclip, Windows).
func copyToClipboard(text string) error {
	var cmd *exec.Cmd
	switch {
	case hasTool("pbcopy"):
		cmd = exec.Command("pbcopy")
	case hasTool("wl-copy"):
		cmd = exec.Command("wl-copy")
	case hasTool("xclip"):
		cmd = exec.Command("xclip", "-selection", "clipboard")
	case hasTool("clip.exe"), hasTool("clip"):
		cmd = exec.Command("clip")
	default:
		return errors.New("no clipboard tool here")
	}
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run()
}

// pageView is a relay's page, laid out as a server's: what it is on the left, what to do on the
// right (one under the other in a narrow window).
func (s relayScreen) pageView(width int) string {
	r := s.r
	where := map[string]string{"docker": "On this computer", "kubernetes": "On Kubernetes  ·  " + r.Namespace, "cloudflare": "On Cloudflare  ·  free plan",
		"elsewhere": "On another machine"}[r.Where]
	state := ""
	switch {
	case r.Status == settingUp:
		state = accent.Render("◐ not finished")
	case r.Where == "elsewhere":
		state = muted.Render("○ runs elsewhere")
	case s.state == "running":
		state = good.Render("● running")
	case s.state != "":
		state = bad.Render("● " + s.state)
	}
	var b strings.Builder
	b.WriteString(bold.Render("🎉 "+r.Name) + "   " + state + "\n" + muted.Render(where) + "\n\n")
	if s.show { // (at the top, its own full-width lines, nothing beside them: a copy off the screen is just the code)
		b.WriteString("  " + muted.Render(s.key.Name+"'s code") + "\n" + s.codeBlock(width) + "\n\n")
	}
	wide := width >= 96
	leftW := width
	if wide {
		leftW = width * 3 / 5
	}
	left := detail(leftW, 12, 0, "Address", "", orDefault(r.URL, "not set yet"))
	if r.Where == "elsewhere" {
		left += detail(leftW, 12, 0, "Files", "", tildePath(r.Dir))
	}
	if r.Where == "cloudflare" {
		left += detail(leftW, 12, 0, "Limits", "", "100,000 requests a day (free). Nothing slows a flood in front of it: the relay keeps its own limits.")
	}
	left += "\n  " + bold.Render("Keys") + "\n"
	if len(r.Keys) == 0 {
		left += "  " + muted.Render("none yet") + "\n"
	}
	for _, k := range r.Keys {
		left += "  " + plain.Render(k.Name) + muted.Render("  added "+k.Added.Format("Jan 2")) + "\n"
	}
	if s.note != "" {
		mark := good.Render("✓ ")
		if strings.Contains(strings.ToLower(s.note), "couldn't") || strings.Contains(s.note, "isn't") {
			mark = bad.Render("✗ ")
		} else if strings.Contains(s.note, "doesn't answer") {
			mark = accent.Render("⚠ ")
		}
		left += "\n" + note(leftW, "  "+mark, s.note)
	}
	if wide {
		actW := width - leftW - 4
		right := bold.Render("What to do") + "\n\n" + s.list.view(actW)
		b.WriteString(lipgloss.JoinHorizontal(lipgloss.Top, lipgloss.NewStyle().Width(leftW).Render(left), "    ", lipgloss.NewStyle().Width(actW).Render(right)))
	} else {
		b.WriteString(strings.TrimRight(left, "\n") + "\n\n" + s.list.view(width))
	}
	return b.String()
}

// toOneKeep redoes the page's choices, keeping what's shown on it.
func (s *relayScreen) toOneKeep() {
	show, key, note := s.show, s.key, s.note
	s.toOne(note)
	s.show, s.key = show, key
	cursor := s.list.cursor
	s.toOneChoices()
	s.list.cursor = cursor
}

// toOneChoices rebuilds the page's choices for what's shown (Show / Hide the code).
func (s *relayScreen) toOneChoices() {
	for i, o := range s.list.opts {
		if s.show && o.value == "showcode" {
			s.list.opts[i] = option{value: "hidecode", title: "Hide the code", desc: "Take it off the screen."}
		}
	}
}
