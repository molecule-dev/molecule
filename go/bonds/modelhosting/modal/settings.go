package modal

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions declares the Modal deployment and proxy-auth settings.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "MODAL_TOKEN_ID", Description: "Modal token id — authenticates the `modal` CLI this bond deploys with (modal.com/settings → API tokens → \"New token\" prints both parts).",
			HelpURL: "https://modal.com/settings", Required: new(true), Example: "ak-XXXXXXXXXXXXXXXXXXXXXXXX"},
		{Key: "MODAL_TOKEN_SECRET", Description: "Modal token secret — the other half of the Modal CLI token.",
			HelpURL: "https://modal.com/settings", Required: new(true), Example: "as-XXXXXXXXXXXXXXXXXXXXXXXX"},
		{Key: "MODAL_WORKSPACE", Description: "Modal workspace name — the first part of every endpoint URL (https://<workspace>--<label>.modal.run). Shown top-left of the Modal dashboard.",
			HelpURL: "https://modal.com/settings", Required: new(true), Example: "my-workspace"},
		{Key: "MODAL_PROXY_TOKEN_ID", Description: `Modal proxy-auth token id — required to CALL endpoints deployed with access "private" (sent as the Modal-Key header).`,
			HelpURL: "https://modal.com/docs/guide/webhook-proxy-auth", Required: new(false), Example: "epk-XXXXXXXXXXXXXXXXXXXXXXXX"},
		{Key: "MODAL_PROXY_TOKEN_SECRET", Description: "Modal proxy-auth token secret — sent as the Modal-Secret header.",
			HelpURL: "https://modal.com/docs/guide/webhook-proxy-auth", Required: new(false), Example: "eps-XXXXXXXXXXXXXXXXXXXXXXXX"},
	}
}
