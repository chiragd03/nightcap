package main

import (
	"context"
	"strings"
	"testing"
)

// What runs is what the screen lists: each setup's steps, in a dry run (titles only, nothing done).
func TestStepsRunAsListed(t *testing.T) {
	t.Setenv("NIGHTCAP_SETUP_HOME", t.TempDir())
	for _, where := range []string{"kubernetes", "cloudrun"} {
		{
			p := samplePlan(where, "home", true)
			if where == "cloudrun" {
				p = cloudSample().plan
			}
			d := &deployer{here: true, kube: where == "kubernetes", cloud: where == "cloudrun", dir: t.TempDir(), b: bundle{plan: p, slug: "t"},
				out: make(chan deployMsg, 100)}
			var ran []string
			step := func(title string, _ func() (string, error)) bool { ran = append(ran, title); return true }
			if d.cloud {
				d.runCloud(context.Background(), step)
			} else {
				d.runKube(context.Background(), step)
			}
			var listed []string
			for _, s := range d.steps() {
				listed = append(listed, s.title)
			}
			if strings.Join(ran, " / ") != strings.Join(listed, " / ") {
				t.Errorf("%s:\n ran    %s\n listed %s", where, strings.Join(ran, " / "), strings.Join(listed, " / "))
			}
		}
	}
}

func TestUnquoteEnv(t *testing.T) {
	for _, raw := range []string{"plain", "with space", "it's $x \"q\"", ""} {
		if got := unquoteEnv(quoteEnv(raw)); got != raw {
			t.Errorf("%q → %q → %q", raw, quoteEnv(raw), got)
		}
	}
}
