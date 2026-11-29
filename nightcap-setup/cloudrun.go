package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strings"
)

// Nightcap on Google Cloud Run: one service, the server. It scales to nothing
// when no one's watching, and to one copy at most (that also caps the cost). Public, with Cloud
// Run's own sign-in check off (the apps do their own: device keys, the admin PIN, the owner key);
// that works under a company's "domain restricted sharing" policy too. Its settings are plain
// values, not Google's Secret Manager (whose free allowance is shared by every project on a
// billing account).

// cloudState is what setting up on Google Cloud has made so far: kept on the deployer, so trying
// again from a failed step has it.
type cloudState struct {
	api    runAPI
	number string // the project's number
	svc    map[string]any
	gen    float64 // the service's generation, as sent
	sent   bool    // the service was sent (by this setup): one by its name is its own
}

// cloudPlan is where in Google Cloud (as which Google account): the project (a new one, made on the last step), its billing
// account, and the region.
type cloudPlan struct {
	account     string
	project     string
	newProject  bool
	billing     string // the billing account's ID, for a new project
	billingName string
	region      string
}

// cloudServiceName is the service's name: Cloud Run's names start with a letter, 49 at most.
func cloudServiceName(slug string) string {
	if slug == "" || slug[0] < 'a' || slug[0] > 'z' {
		slug = "nightcap-" + slug
	}
	if len(slug) > 49 {
		slug = strings.TrimRight(slug[:49], "-")
	}
	return slug
}

// cloudPublicURL is the address Cloud Run gives a service, worked out ahead (from the project's
// number), so the server knows it from its first start.
func cloudPublicURL(service, projectNumber, region string) string {
	return fmt.Sprintf("https://%s-%s.%s.run.app", service, projectNumber, region)
}

// reachableFromGoogle says whether Google's machines could reach a database at [host]: not one on
// this computer or a home network.
func reachableFromGoogle(host string) bool {
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".local") || !strings.Contains(host, ".") && net.ParseIP(host) == nil {
		return false
	}
	if ip := net.ParseIP(host); ip != nil {
		_, cgnat, _ := net.ParseCIDR("100.64.0.0/10") // (Tailscale, carrier-grade NAT)
		return !(ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || cgnat.Contains(ip))
	}
	return true
}

// withTLS adds sslmode=require to a database address that doesn't say (Google's machines reach it
// over the internet).
func withTLS(raw string) string {
	u, err := url.Parse(normalizeURL(raw))
	if err != nil || u.Query().Get("sslmode") != "" {
		return raw
	}
	q := u.Query()
	q.Set("sslmode", "require")
	u.RawQuery = q.Encode()
	return u.String()
}

// cloudService is the service as Cloud Run's API takes it. [server] is the image, by digest.
func (b bundle) cloudService(service, server, publicURL string) map[string]any {
	env := func(kv ...[2]string) []any {
		var out []any
		for _, x := range kv {
			out = append(out, map[string]any{"name": x[0], "value": x[1]})
		}
		return out
	}
	var serverEnv [][2]string
	for _, kv := range b.serverEnv() {
		switch kv[0] {
		case "PORT", "PUBLIC_URL": // (Cloud Run gives the port; the address is below)
			continue
		case "DATABASE_URL":
			kv[1] = withTLS(kv[1])
		}
		serverEnv = append(serverEnv, kv)
	}
	serverEnv = append(serverEnv, [2]string{"TRUSTED_PROXY", "1"}, [2]string{"PUBLIC_URL", publicURL})
	containers := []any{map[string]any{
		"name":      "server",
		"image":     server,
		"ports":     []any{map[string]any{"containerPort": 8080}},
		"resources": map[string]any{"limits": map[string]any{"cpu": "1", "memory": "768Mi"}},
		"env":       env(serverEnv...),
	}}
	return map[string]any{
		"apiVersion": "serving.knative.dev/v1",
		"kind":       "Service",
		"metadata": map[string]any{
			"name":      service,
			"namespace": b.plan.cloud.project,
			"labels":    map[string]any{"made-by": "nightcap-setup"},
			"annotations": map[string]any{
				"run.googleapis.com/launch-stage": "GA",
				// Public: the apps sign in their own way (see the top of this file).
				"run.googleapis.com/invoker-iam-disabled": "true",
			},
		},
		"spec": map[string]any{
			"template": map[string]any{
				"metadata": map[string]any{"annotations": map[string]any{
					// At most one copy (it caps the cost too), none when no one's watching.
					"autoscaling.knative.dev/maxScale": "1",
					"autoscaling.knative.dev/minScale": "0",
					// More CPU while starting, so a first request after a quiet spell is quick.
					"run.googleapis.com/startup-cpu-boost": "true",
				}},
				"spec": map[string]any{
					"containerConcurrency": 80,
					"timeoutSeconds":       600, // (a Home refresh can take a couple of minutes)
					"containers":           containers,
				},
			},
		},
	}
}

func (b bundle) cloudReadme(service string) string {
	c := b.plan.cloud
	var s strings.Builder
	w := func(format string, a ...any) { fmt.Fprintf(&s, format+"\n", a...) }
	w("# %s", b.plan.settings.name)
	w("")
	w("A Nightcap server on Google Cloud Run, made by nightcap-setup.")
	w("")
	w("- Project: %s, region %s (%s), service %s.", c.project, c.region, regionName(c.region), service)
	w("- Its settings and keys are in service.json and nightcap.env here: keep them private.")
	w("- It scales to nothing when no one's watching, and to one copy at most.")
	w("")
	w("Manage it with the nightcap command (Manage your servers), or in Google's console:")
	w("https://console.cloud.google.com/run/detail/%s/%s?project=%s", c.region, service, c.project)
	return s.String()
}

func jsonIndent(v any) string {
	data, _ := json.MarshalIndent(v, "", "  ")
	return string(data) + "\n"
}
