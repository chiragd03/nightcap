package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
)

func typeText(m tea.Model, s string) tea.Model {
	for _, r := range s {
		m, _ = m.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{r}})
	}
	return m
}

// runRelay lets a relay op's steps run to their end on the screen.
func runRelay(t *testing.T, m tea.Model) tea.Model {
	t.Helper()
	for i := 0; i < 20 && m.(app).screen == relayScreenID && m.(app).relay.stage == rsRun && !m.(app).relay.ended; i++ {
		msg := m.(app).relay.listen()()
		m, _ = m.Update(msg)
	}
	return m
}

func TestRelayScreens(t *testing.T) {
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	var m tea.Model = newApp()
	m, _ = m.Update(tea.WindowSizeMsg{Width: 100, Height: 40})
	m = press(m, "right", "right", "enter") // the Watch parties card
	if v := viewOf(m); !strings.Contains(v, "Watch parties 🎉") || !strings.Contains(v, "Add a relay") {
		t.Fatalf("watch parties:\n%s", v)
	}
	m = press(m, "enter") // Add a relay
	if v := viewOf(m); !strings.Contains(v, "Where should the relay run?") || !strings.Contains(v, "On another machine") {
		t.Fatalf("where:\n%s", v)
	}
	a := m.(app)
	a.relay.list.cursor = 2 // On another machine: no address asked, only its name
	m = press(a, "enter")
	if v := viewOf(m); !strings.Contains(v, "Name it") || !strings.Contains(v, "Home relay") {
		t.Fatalf("name:\n%s", v)
	}
	for i := 0; i < 20; i++ {
		m, _ = m.Update(tea.KeyMsg{Type: tea.KeyBackspace})
	}
	m = runRelay(t, press(typeText(m, "Cabin parties"), "enter"))
	if d := m.(app).relay.r.Dir; !strings.HasSuffix(d, "/relays/cabin-parties") {
		t.Errorf("its folder isn't named after it: %s", d)
	}
	if v := viewOf(m); !strings.Contains(v, "Set its address") || !strings.Contains(v, "not set yet") || !strings.Contains(v, "Copy ") {
		t.Fatalf("made with no address:\n%s", v)
	}
	m = press(m, "enter") // Set its address
	m = typeText(m, "http://8.8.8.8:8787")
	m = press(m, "enter")
	if v := viewOf(m); !strings.Contains(v, "Http is only for a home network address") {
		t.Errorf("a public http address taken:\n%s", v)
	}
	for i := 0; i < 20; i++ {
		m, _ = m.Update(tea.KeyMsg{Type: tea.KeyBackspace})
	}
	m = typeText(m, "https://party.myhouse.net")
	m = runRelay(t, press(m, "enter"))
	a = m.(app)
	a.relay.show = true // (Show: the page draws its code)
	a.relay.key = a.relay.r.Keys[0]
	m = a
	v := viewOf(m)
	// The code, as copied off the screen (line breaks and margins dropped), is the server's form.
	code := ""
	for _, l := range strings.Split(v, "\n") {
		l = strings.Trim(l, "│ ")
		if strings.HasPrefix(l, "nightcap-relay:v1:") || code != "" && code[len(code)-1] != '!' && !strings.Contains(l, " ") && l != "" && !strings.HasPrefix(l, "┃") {
			code += l
		} else if code != "" {
			break
		}
	}
	raw := strings.TrimPrefix(code, "nightcap-relay:v1:")
	data, err := base64.RawURLEncoding.DecodeString(raw)
	var o map[string]any
	if err != nil || json.Unmarshal(data, &o) != nil || o["url"] != "https://party.myhouse.net" || o["keyId"] != "key-1" || o["name"] != "Cabin parties" {
		t.Errorf("code from the screen: %q → %v %v", code, o, err)
	}
	if !strings.Contains(v, "Copy a code") || !strings.Contains(v, "Key 1") || !strings.Contains(v, "Cabin parties") {
		t.Errorf("its page:\n%s", v)
	}
	// A key renamed: no restart, its name on the page.
	a = m.(app)
	for i, o := range a.relay.list.opts {
		if o.value == "renamekey" {
			a.relay.list.cursor = i
		}
	}
	m = press(a, "enter") // (one key: straight to its name)
	for i := 0; i < 10; i++ {
		m, _ = m.Update(tea.KeyMsg{Type: tea.KeyBackspace})
	}
	m = press(typeText(m, "Home server"), "enter")
	if v := viewOf(m); !strings.Contains(v, "Home server") || m.(app).relay.r.Keys[0].Name != "Home server" {
		t.Errorf("renamed key:\n%s", v)
	}
	m, _ = m.Update(tea.WindowSizeMsg{Width: 130, Height: 40})
	if v := viewOf(m); !strings.Contains(v, "What to do") {
		t.Errorf("wide: not side by side:\n%s", v)
	}
	m = press(m, "esc")
	if v := viewOf(m); !strings.Contains(v, "🎉 Cabin parties") || !strings.Contains(v, "1 key") {
		t.Errorf("the list after:\n%s", v)
	}
	m = press(m, "esc")
	if m.(app).screen != welcomeScreen || !strings.Contains(viewOf(m), "1 relay here.") {
		t.Errorf("Welcome after:\n%s", viewOf(m))
	}
	fmt.Print("")
}

func TestRelayOutdated(t *testing.T) {
	old := savedRelay{Where: "docker", Image: "docker.io/chiragdahiya3/nightcap-party:1.0.0"}
	for _, c := range []struct {
		r    savedRelay
		want bool
	}{
		{old, true},
		{savedRelay{Where: "docker", Image: partyImage}, false},
		{savedRelay{Where: "kubernetes", Image: old.Image}, true},
		{savedRelay{Where: "elsewhere", Image: old.Image}, false}, // (its compose.yaml is the owner's)
		{savedRelay{Where: "docker", Image: old.Image, Status: settingUp}, false},
		{savedRelay{Where: "docker"}, false},
	} {
		if got := c.r.outdated(); got != c.want {
			t.Errorf("%+v: %v", c.r, got)
		}
	}
	if !strings.Contains(relayCompose(old, "p", 8787), "nightcap-party:1.0.0") || !strings.Contains(relayCompose(savedRelay{}, "", 8787), partyImage) {
		t.Error("compose.yaml's image isn't the relay's")
	}
	if partyVersion() != "1.0.1" {
		t.Error(partyVersion())
	}
}
