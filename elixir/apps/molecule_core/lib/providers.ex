defmodule Molecule.AgentTranscript do
  use Molecule.Provider, "agent-transcript"
end

defmodule Molecule.Audit do
  use Molecule.Provider, "audit"
end

defmodule Molecule.Compliance do
  use Molecule.Provider, "compliance"
end

defmodule Molecule.CryptoPrices do
  use Molecule.Provider, "crypto-prices"
end

defmodule Molecule.DocumentText do
  use Molecule.Provider, "document-text"
end

defmodule Molecule.DrugDatabase do
  use Molecule.Provider, "drug-database"
end

defmodule Molecule.EquityPrices do
  use Molecule.Provider, "equity-prices"
end

defmodule Molecule.FeatureFlags do
  use Molecule.Provider, "feature-flags"
end

defmodule Molecule.Flights do
  use Molecule.Provider, "flights"
end

defmodule Molecule.FxRates do
  use Molecule.Provider, "fx-rates"
end

defmodule Molecule.Hotels do
  use Molecule.Provider, "hotels"
end

defmodule Molecule.ImportExport do
  use Molecule.Provider, "import-export"
end

defmodule Molecule.MediaStreaming do
  use Molecule.Provider, "media-streaming"
end

defmodule Molecule.NutritionDatabase do
  use Molecule.Provider, "nutrition-database"
end

defmodule Molecule.OauthClient do
  use Molecule.Provider, "oauth-client"
end

defmodule Molecule.Permissions do
  use Molecule.Provider, "permissions"
end

defmodule Molecule.Reporting do
  use Molecule.Provider, "reporting"
end

defmodule Molecule.Screenshots do
  use Molecule.Provider, "screenshots"
end

defmodule Molecule.TextProvenance do
  use Molecule.Provider, "text-provenance"
end

defmodule Molecule.Travel do
  use Molecule.Provider, "travel"
end

defmodule Molecule.Weather do
  use Molecule.Provider, "weather"
end

defmodule Molecule.WebContent do
  use Molecule.Provider, "web-content"
end

defmodule Molecule.Workflow do
  use Molecule.Provider, "workflow"
end

defmodule Molecule.Sms do
  use Molecule.Provider, "sms"
end

defmodule Molecule.TwoFactor do
  use Molecule.Provider, "two-factor"
end

defmodule Molecule.Esign do
  use Molecule.Provider, "esign"
end

defmodule Molecule.Shipping do
  use Molecule.Provider, "shipping"
end

defmodule Molecule.VideoMeetings do
  use Molecule.Provider, "video-meetings"
end

defmodule Molecule.VideoRooms do
  use Molecule.Provider, "video-rooms"
end

defmodule Molecule.Webhook do
  use Molecule.Provider, "webhook"
end

defmodule Molecule.NotificationCenter do
  use Molecule.Provider, "notification-center"
end

defmodule Molecule.Geolocation do
  use Molecule.Provider, "geolocation"
end

defmodule Molecule.Image do
  use Molecule.Provider, "image"
end

defmodule Molecule.MultiTenancy do
  use Molecule.Provider, "multi-tenancy"
end

defmodule Molecule.Pdf do
  use Molecule.Provider, "pdf"
end

defmodule Molecule.Sitemap do
  use Molecule.Provider, "sitemap"
end

defmodule Molecule.Templating do
  use Molecule.Provider, "templating"
end

defmodule Molecule.Calendar do
  use Molecule.Provider, "calendar"
end

defmodule Molecule.Kyc do
  use Molecule.Provider, "kyc"
end

defmodule Molecule.Scheduler do
  use Molecule.Provider, "scheduler"
end

defmodule Molecule.Content do
  use Molecule.Provider, "content"

  def content_validation_error?(%{"code" => "CONTENT_VALIDATION", "path" => path})
      when is_binary(path),
      do: true

  def content_validation_error?(%{code: "CONTENT_VALIDATION", path: path}) when is_binary(path),
    do: true

  def content_validation_error?(_), do: false
end

defmodule Molecule.Cron do
  use Molecule.Provider, "cron"
  @callback close(term()) :: term()
  @optional_callbacks close: 1
  def close do
    {mod, opts} = provider!()
    if Code.ensure_loaded?(mod) and function_exported?(mod, :close, 1), do: mod.close(opts)
    :ok
  end
end

defmodule Molecule.DeployRollout do
  use Molecule.Provider, "deploy-rollout"
end
