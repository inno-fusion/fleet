package service

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fleetdm/fleet/v4/pkg/fleethttp"
	"github.com/fleetdm/fleet/v4/server/config"
	"github.com/fleetdm/fleet/v4/server/fleet"
	"github.com/fleetdm/fleet/v4/server/mock"
	"github.com/fleetdm/fleet/v4/server/test"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type selfHostedGeneratorCall struct {
	path, model, authorization string
	body                       map[string]any
}

// fakeSelfHostedGenerator answers each path with the status and body set for it and records every call.
type fakeSelfHostedGenerator struct {
	srv       *httptest.Server
	mu        sync.Mutex
	calls     []selfHostedGeneratorCall
	responses map[string][2]any
	delay     time.Duration
}

func newFakeSelfHostedGenerator(t *testing.T) *fakeSelfHostedGenerator {
	f := &fakeSelfHostedGenerator{responses: map[string][2]any{}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.mu.Lock()
		f.calls = append(f.calls, selfHostedGeneratorCall{path: r.URL.Path, model: r.Header.Get(aiGeneratorModelHeader), authorization: r.Header.Get("Authorization"), body: body})
		resp, ok := f.responses[r.URL.Path]
		delay := f.delay
		f.mu.Unlock()
		if delay > 0 {
			select {
			case <-time.After(delay):
			case <-r.Context().Done():
				return
			}
		}
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(resp[0].(int))
		_, _ = w.Write([]byte(resp[1].(string)))
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeSelfHostedGenerator) respond(path string, status int, body string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.responses[path] = [2]any{status, body}
}

func (f *fakeSelfHostedGenerator) recorded() []selfHostedGeneratorCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]selfHostedGeneratorCall(nil), f.calls...)
}

// newSelfHostedAutofillTestService has an unexpired Premium license and key, so any request that still went to
// fleetdm.com would carry the key.
func newSelfHostedAutofillTestService(t *testing.T, generatorURL string, timeout time.Duration) (fleet.Service, context.Context, *mock.Store) {
	ds := new(mock.Store)
	ds.AppConfigFunc = func(ctx context.Context) (*fleet.AppConfig, error) {
		cfg := &fleet.AppConfig{}
		cfg.ServerSettings.ServerURL = "https://fleet.example.com"
		cfg.MDM.EnabledAndConfigured = true
		cfg.MDM.WindowsEnabledAndConfigured = true
		return cfg, nil
	}
	fleetConfig := config.TestConfig()
	fleetConfig.License.Key = "test-license-key"
	fleetConfig.AI.GeneratorURL = generatorURL
	fleetConfig.AI.GeneratorTimeout = timeout
	lic := &fleet.LicenseInfo{Tier: fleet.TierPremium, Expiration: time.Now().Add(time.Hour)}
	svc, ctx := newTestServiceWithConfig(t, ds, fleetConfig, nil, nil, &TestServerOpts{License: lic})
	return svc, test.UserContext(ctx, test.UserAdmin), ds
}

func TestSelfHostedAIGeneratorRouting(t *testing.T) {
	gen := newFakeSelfHostedGenerator(t)
	svc, ctx, ds := newSelfHostedAutofillTestService(t, gen.srv.URL+"/", 0)

	gen.respond(autofillConfigProfileNameDescriptionPath, http.StatusOK, `{"name": "Disable AirDrop", "description": "Turns off AirDrop."}`)
	name, description, err := svc.AutofillConfigProfileNameDescription(ctx, "Turn off AirDrop", "apple")
	require.NoError(t, err)
	assert.Equal(t, "Disable AirDrop", name)
	assert.Equal(t, "Turns off AirDrop.", description)

	gen.respond(autofillConfigProfileContentPath, http.StatusBadRequest, `{"error": "couldNotGenerateProfile", "reason": "No such setting."}`)
	_, err = svc.AutofillConfigProfileContent(withAIModel(ctx, "gpt-6.1-sol"), "Turn off the moon", "apple", 0)
	requireAutofillError(t, err, "natural_language_instructions", "No such setting.", true)

	gen.respond(aiGeneratorPolicyPath, http.StatusOK, `{"risks": "Unencrypted disks.", "whatWillProbablyHappenDuringMaintenance": "We will turn on FileVault."}`)
	risks, resolution, err := svc.AutofillPolicySql(ctx, "SELECT 1 FROM disk_encryption WHERE encrypted = 1;")
	require.NoError(t, err)
	assert.Equal(t, "Unencrypted disks.", risks)
	assert.Equal(t, "We will turn on FileVault.", resolution)

	calls := gen.recorded()
	require.Len(t, calls, 3)
	assert.Equal(t, autofillConfigProfileNameDescriptionPath, calls[0].path)
	assert.Equal(t, autofillConfigProfileContentPath, calls[1].path)
	assert.Equal(t, aiGeneratorPolicyPath, calls[2].path)
	assert.Equal(t, "", calls[0].model)
	assert.Equal(t, "gpt-6.1-sol", calls[1].model)
	for _, c := range calls[:2] {
		assert.NotContains(t, c.body, "fleetLicenseKey", c.path)
		assert.Empty(t, c.authorization, c.path)
		assert.Equal(t, "apple", c.body["platform"], c.path)
	}
	// No registration, so the stored fleetdm.com secret is never read and nothing is counted for a decline.
	assert.False(t, ds.GetAllMDMConfigAssetsByNameFuncInvoked)
	assert.False(t, ds.IncrementAIGeneratedProfileCountFuncInvoked)
}

func TestSelfHostedAIGeneratorRejectsBadModel(t *testing.T) {
	gen := newFakeSelfHostedGenerator(t)
	svc, ctx, _ := newSelfHostedAutofillTestService(t, gen.srv.URL, 0)

	_, err := svc.AutofillConfigProfileContent(withAIModel(ctx, "gpt 6; rm -rf"), "Turn off AirDrop", "apple", 0)
	requireBadRequest(t, err, "'model'")
	assert.Empty(t, gen.recorded())
}

func TestSelfHostedAIGeneratorTimeout(t *testing.T) {
	gen := newFakeSelfHostedGenerator(t)
	gen.respond(autofillConfigProfileNameDescriptionPath, http.StatusOK, `{"name": "n", "description": "d"}`)
	gen.delay = 2 * time.Second
	svc, ctx, _ := newSelfHostedAutofillTestService(t, gen.srv.URL, 100*time.Millisecond)

	start := time.Now()
	_, _, err := svc.AutofillConfigProfileNameDescription(ctx, "Turn off AirDrop", "apple")
	require.Error(t, err)
	assert.Less(t, time.Since(start), time.Second)

	s := &Service{config: config.TestConfig()}
	s.config.AI.GeneratorURL, s.config.AI.GeneratorTimeout = gen.srv.URL, 100*time.Millisecond
	assert.Equal(t, 100*time.Millisecond, s.autofillTimeout())
	s.config.AI.GeneratorTimeout = 0
	assert.Equal(t, aiGeneratorDefaultWait, s.autofillTimeout())
	s.config.AI.GeneratorURL = ""
	assert.Equal(t, autofillConfigProfileTimeout, s.autofillTimeout())
}

func TestAutofillModels(t *testing.T) {
	gen := newFakeSelfHostedGenerator(t)
	gen.respond(aiGeneratorModelsPath, http.StatusOK, `{"models": [{"id": "gpt-6.1-sol", "provider": "chatgpt"}, {"id": "glm-5.3", "provider": "ollama_chat"}], "default_model": "gpt-6.1-sol"}`)

	t.Run("self-hosted", func(t *testing.T) {
		svc, ctx, _ := newSelfHostedAutofillTestService(t, gen.srv.URL, 75*time.Second)
		models, err := svc.AutofillModels(ctx)
		require.NoError(t, err)
		assert.True(t, models.SelfHosted)
		assert.Equal(t, "gpt-6.1-sol", models.DefaultModel)
		assert.Equal(t, 75, models.TimeoutSeconds)
		assert.Equal(t, []fleet.AutofillModel{{ID: "gpt-6.1-sol", Provider: "chatgpt"}, {ID: "glm-5.3", Provider: "ollama_chat"}}, models.Models)

		_, err = svc.AutofillModels(test.UserContext(ctx, test.UserObserver))
		requireAutofillAuthz(t, false, err)
	})

	t.Run("no generator", func(t *testing.T) {
		before := len(gen.recorded())
		svc, ctx, _ := newSelfHostedAutofillTestService(t, "", 0)
		models, err := svc.AutofillModels(ctx)
		require.NoError(t, err)
		assert.False(t, models.SelfHosted)
		assert.Empty(t, models.Models)
		assert.Len(t, gen.recorded(), before)
	})

	t.Run("AI features disabled", func(t *testing.T) {
		before := len(gen.recorded())
		svc, ctx, ds := newSelfHostedAutofillTestService(t, gen.srv.URL, 0)
		ds.AppConfigFunc = func(ctx context.Context) (*fleet.AppConfig, error) {
			cfg := &fleet.AppConfig{}
			cfg.ServerSettings.AIFeaturesDisabled = true
			return cfg, nil
		}
		models, err := svc.AutofillModels(ctx)
		require.NoError(t, err)
		assert.False(t, models.SelfHosted)
		assert.Empty(t, models.Models)
		assert.Len(t, gen.recorded(), before)
	})
}

func TestAIGeneratorDoesNotFollowRedirects(t *testing.T) {
	var elsewhere atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { elsewhere.Add(1) }))
	t.Cleanup(target.Close)
	gen := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	t.Cleanup(gen.Close)
	svc, ctx, _ := newSelfHostedAutofillTestService(t, gen.URL, 0)

	_, err := svc.AutofillModels(ctx)
	require.Error(t, err)
	_, _, err = svc.AutofillConfigProfileNameDescription(ctx, "Turn off AirDrop", "apple")
	require.Error(t, err)
	_, _, err = svc.AutofillPolicySql(ctx, "SELECT 1;")
	require.Error(t, err)
	assert.Zero(t, elsewhere.Load())
}

// Production runs with private-network blocking on, and the generator sits on a private container network (here,
// loopback). Not parallel: the blocking mode is process-wide.
func TestSelfHostedAIGeneratorBypassesNetworkBlocking(t *testing.T) {
	gen := newFakeSelfHostedGenerator(t)
	gen.respond(aiGeneratorModelsPath, http.StatusOK, `{"models": [{"id": "gpt-6.1-sol", "provider": "chatgpt"}], "default_model": "gpt-6.1-sol"}`)
	gen.respond(autofillConfigProfileNameDescriptionPath, http.StatusOK, `{"name": "n", "description": "d"}`)
	gen.respond(aiGeneratorPolicyPath, http.StatusOK, `{"risks": "r", "whatWillProbablyHappenDuringMaintenance": "w"}`)
	svc, ctx, _ := newSelfHostedAutofillTestService(t, gen.srv.URL, 0)

	fleethttp.SetNetworkBlockingMode(fleethttp.BlockingFull)
	t.Cleanup(func() { fleethttp.SetNetworkBlockingMode(fleethttp.BlockingDisabled) })

	_, err := fleethttp.NewClient().Get(gen.srv.URL + aiGeneratorModelsPath)
	require.ErrorIs(t, err, fleethttp.ErrPrivateNetworkBlocked)

	models, err := svc.AutofillModels(ctx)
	require.NoError(t, err)
	assert.Equal(t, "gpt-6.1-sol", models.DefaultModel)
	_, _, err = svc.AutofillConfigProfileNameDescription(ctx, "Turn off AirDrop", "apple")
	require.NoError(t, err)
	_, _, err = svc.AutofillPolicySql(ctx, "SELECT 1;")
	require.NoError(t, err)
	assert.Len(t, gen.recorded(), 3)

	// fleethttp's 60s default would cut off generations that ai.generator_timeout allows.
	assert.Zero(t, aiGeneratorClient(0).Timeout)
}

func TestAIRequestsNeverGoToFleetDM(t *testing.T) {
	for rawURL, want := range map[string]bool{
		"https://fleetdm.com":                    true,
		"https://FleetDM.com/api/v1/x":           true,
		"https://www.fleetdm.com/api":            true,
		"://not a url":                           true,
		"https://notfleetdm.com/api":             false,
		"http://fleet-ai:8080/api/v1/x":          false,
		"http://localhost:2024/api/v1/generator": false,
	} {
		assert.Equal(t, want, sendsToFleetDM(rawURL), rawURL)
	}

	svc, ctx, ds := newSelfHostedAutofillTestService(t, "", 0)
	_, _, err := svc.AutofillConfigProfileNameDescription(ctx, "Turn off AirDrop", "apple")
	requireBadRequest(t, err, "ai.generator_url")
	_, err = svc.AutofillConfigProfileContent(ctx, "Turn off AirDrop", "apple", 0)
	requireBadRequest(t, err, "ai.generator_url")
	_, _, err = svc.AutofillPolicySql(ctx, "SELECT 1 FROM disk_encryption WHERE encrypted = 1;")
	requireBadRequest(t, err, "ai.generator_url")
	// Refused before registering with fleetdm.com, which would store a secret.
	assert.False(t, ds.GetAllMDMConfigAssetsByNameFuncInvoked)
	assert.False(t, ds.InsertOrReplaceMDMConfigAssetFuncInvoked)

	// A generator URL on fleetdm.com counts as no generator.
	svc, ctx, ds = newSelfHostedAutofillTestService(t, "https://fleetdm.com/", 0)
	_, _, err = svc.AutofillConfigProfileNameDescription(ctx, "Turn off AirDrop", "apple")
	requireBadRequest(t, err, "ai.generator_url")
	_, err = svc.AutofillConfigProfileContent(ctx, "Turn off AirDrop", "apple", 0)
	requireBadRequest(t, err, "ai.generator_url")
	_, _, err = svc.AutofillPolicySql(ctx, "SELECT 1;")
	requireBadRequest(t, err, "ai.generator_url")
	models, err := svc.AutofillModels(ctx)
	require.NoError(t, err)
	assert.False(t, models.SelfHosted)
	assert.False(t, ds.GetAllMDMConfigAssetsByNameFuncInvoked)
}
