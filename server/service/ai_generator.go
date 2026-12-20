package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/fleetdm/fleet/v4/pkg/fleethttp"
	"github.com/fleetdm/fleet/v4/server/contexts/ctxerr"
	"github.com/fleetdm/fleet/v4/server/fleet"
)

// With ai.generator_url set, Fleet sends its AI requests to a self-hosted generator on its own network
// (tools/mod-project/ai-generator) instead of fleetdm.com. It sends no license key, never registers, and lets
// admins pick the model that writes profiles. Without it the AI features refuse every request: this build never
// sends prompts, SQL or the server URL to fleetdm.com.

const (
	aiGeneratorPolicyPath  = "/api/v1/get-human-interpretation-from-osquery-sql"
	aiGeneratorModelsPath  = "/models"
	aiGeneratorModelHeader = "X-Fleet-AI-Model"
	aiGeneratorDefaultWait = 90 * time.Second
)

var aiModelIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:/@-]{1,128}$`)

type aiModelContextKey struct{}

func withAIModel(ctx context.Context, model string) context.Context {
	if model == "" {
		return ctx
	}
	return context.WithValue(ctx, aiModelContextKey{}, model)
}

func aiModelFromContext(ctx context.Context) string {
	model, _ := ctx.Value(aiModelContextKey{}).(string)
	return model
}

// aiGeneratorURL treats a fleetdm.com address as unset, so every AI path refuses it like a missing generator.
func (svc *Service) aiGeneratorURL() string {
	u := strings.TrimSuffix(svc.config.AI.GeneratorURL, "/")
	if u != "" && sendsToFleetDM(u) {
		return ""
	}
	return u
}

// autofillTimeout is the budget for one AI request: upstream's, or the self-hosted generator's, whose models
// take longer than fleetdm.com's.
func (svc *Service) autofillTimeout() time.Duration {
	if svc.aiGeneratorURL() == "" {
		return autofillConfigProfileTimeout
	}
	if svc.config.AI.GeneratorTimeout > 0 {
		return svc.config.AI.GeneratorTimeout
	}
	return aiGeneratorDefaultWait
}

// sendsToFleetDM reports whether an AI request to rawURL would leave for fleetdm.com. Tests and dev builds point
// upstream's URLs at local servers, which stay allowed.
func sendsToFleetDM(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return true
	}
	host := strings.ToLower(u.Hostname())
	return host == "fleetdm.com" || strings.HasSuffix(host, ".fleetdm.com")
}

func errAIGeneratorNotConfigured(ctx context.Context) error {
	return ctxerr.Wrap(ctx, &fleet.BadRequestError{
		Message: "AI features need a self-hosted AI generator (ai.generator_url). This Fleet build never sends AI requests to fleetdm.com.",
	})
}

func validateAIModel(ctx context.Context) error {
	if model := aiModelFromContext(ctx); model != "" && !aiModelIDPattern.MatchString(model) {
		return ctxerr.Wrap(ctx, &fleet.BadRequestError{Message: "'model' is not a valid model name"})
	}
	return nil
}

// aiGeneratorClient is the HTTP client for ai.generator_url. fleethttp's dialer refuses private and loopback addresses
// to stop requests to URLs that Fleet users set, but ai.generator_url is server configuration, like the S3 or MySQL
// address, and the generator usually runs on a private container network. Redirects aren't followed, so the bypass
// never reaches past that address. A zero timeout leaves the deadline to the caller's context.
func aiGeneratorClient(timeout time.Duration) *http.Client {
	cli := fleethttp.NewClient(fleethttp.WithTimeout(timeout), fleethttp.WithoutOTEL(), fleethttp.WithFollowRedir(false))
	if tr, ok := cli.Transport.(*http.Transport); ok {
		tr.DialContext = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	}
	return cli
}

// postJSONToSelfHostedGenerator has no timeout of its own: the caller's context carries ai.generator_timeout.
func postJSONToSelfHostedGenerator(ctx context.Context, url string, reqBody map[string]any, model string) (int, []byte, error) {
	encodedBody, err := json.Marshal(reqBody)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(encodedBody))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if model != "" {
		req.Header.Set(aiGeneratorModelHeader, model)
	}
	resp, err := aiGeneratorClient(0).Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, autofillConfigProfileMaxResponseBytes))
	if err != nil {
		return 0, nil, err
	}
	return resp.StatusCode, body, nil
}

////////////////////////////////////////////////////////////////////////////////
// GET /autofill/models
////////////////////////////////////////////////////////////////////////////////

type autofillModelsResponse struct {
	*fleet.AutofillModels
	Err error `json:"error,omitempty"`
}

func (r autofillModelsResponse) Error() error { return r.Err }

func autofillModelsEndpoint(ctx context.Context, request any, svc fleet.Service) (fleet.Errorer, error) {
	models, err := svc.AutofillModels(ctx)
	if err != nil {
		return autofillModelsResponse{Err: err}, nil
	}
	return autofillModelsResponse{AutofillModels: models}, nil
}

func (svc *Service) AutofillModels(ctx context.Context) (*fleet.AutofillModels, error) {
	if err := svc.authorizeConfigProfileWriteOnAnyFleet(ctx); err != nil {
		return nil, err
	}
	appConfig, err := svc.ds.AppConfig(ctx)
	if err != nil {
		return nil, ctxerr.Wrap(ctx, err, "get app config")
	}
	base := svc.aiGeneratorURL()
	if base == "" || appConfig.ServerSettings.AIFeaturesDisabled {
		return &fleet.AutofillModels{Models: []fleet.AutofillModel{}}, nil
	}

	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+aiGeneratorModelsPath, nil)
	if err != nil {
		return nil, ctxerr.Wrap(ctx, err, "build AI generator models request")
	}
	resp, err := aiGeneratorClient(0).Do(req)
	if err != nil {
		return nil, ctxerr.Wrap(ctx, AutofillError{Message: "Couldn't reach the AI generator", InternalErr: err})
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, ctxerr.Wrap(ctx, AutofillError{
			Message:     "Couldn't list the AI generator's models",
			InternalErr: fmt.Errorf("AI generator returned %d", resp.StatusCode),
		})
	}
	var listed struct {
		Models       []fleet.AutofillModel `json:"models"`
		DefaultModel string                `json:"default_model"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&listed); err != nil {
		return nil, ctxerr.Wrap(ctx, AutofillError{Message: "Couldn't read the AI generator's models", InternalErr: err})
	}
	if listed.Models == nil {
		listed.Models = []fleet.AutofillModel{}
	}
	if listed.DefaultModel == "" {
		return nil, ctxerr.Wrap(ctx, AutofillError{Message: "Couldn't read the AI generator's models", InternalErr: errors.New("no default model")})
	}
	return &fleet.AutofillModels{
		SelfHosted:     true,
		Models:         listed.Models,
		DefaultModel:   listed.DefaultModel,
		TimeoutSeconds: int(svc.autofillTimeout() / time.Second),
	}, nil
}
