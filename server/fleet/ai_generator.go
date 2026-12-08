package fleet

// AutofillModels lists the LLM models a self-hosted AI generator (ai.generator_url) offers for generating
// configuration profiles.
type AutofillModels struct {
	// SelfHosted is false without ai.generator_url, when the AI features are off.
	SelfHosted     bool            `json:"self_hosted"`
	Models         []AutofillModel `json:"models"`
	DefaultModel   string          `json:"default_model"`
	TimeoutSeconds int             `json:"timeout_seconds"`
}

type AutofillModel struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
}
