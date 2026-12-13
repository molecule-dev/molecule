defmodule Molecule.Push do
  @moduledoc "Route web and native notifications through independent platform bonds."
  alias Molecule.{Bond, Capture}
  @type provider :: {module(), term()}
  @callback send(term(), map() | String.t(), map(), map() | nil) :: map()
  @callback send_many(term(), list(), map(), map() | nil) :: list()
  @callback configure(term(), map() | nil) :: term()
  @callback generate_vapid_keys(term()) :: map()
  @callback get_public_key(term()) :: String.t() | nil
  @callback fetch_public_key(term()) :: String.t() | nil
  @optional_callbacks fetch_public_key: 1
  @type_name "push-notifications"
  def set_provider(provider), do: Bond.bond(@type_name, provider)
  def get_provider, do: Bond.get(@type_name)
  def has_provider?, do: Bond.bonded?(@type_name)

  def provider!,
    do:
      get_provider() ||
        raise(
          "No push notification provider bonded. Call setProvider() with a PushNotificationProvider implementation (e.g. @molecule/api-push-notifications-web-push)."
        )

  def set_native_provider(platform, provider), do: Bond.bond(@type_name, platform, provider)
  def get_native_provider(platform), do: Bond.get(@type_name, platform)
  def has_native_provider?(platform), do: Bond.bonded?(@type_name, platform)

  def native_provider!(platform),
    do:
      get_native_provider(platform) ||
        raise(
          "No native push notification provider bonded for platform '#{platform}'. Call setNativeProvider('#{platform}', provider) (e.g. @molecule/api-push-notifications-fcm)."
        )

  def configure(config \\ nil), do: Capture.invoke(provider!(), :configure, [config])

  def send(subscription, payload, opts \\ nil),
    do: Capture.invoke(provider!(), :send, [subscription, payload, opts])

  def send_many(subscriptions, payload, opts \\ nil),
    do: Capture.invoke(provider!(), :send_many, [subscriptions, payload, opts])

  def generate_vapid_keys, do: Capture.invoke(provider!(), :generate_vapid_keys, [])
  def get_public_key, do: Capture.invoke(provider!(), :get_public_key, [])

  def fetch_public_key do
    {mod, config} = provider!()

    if Code.ensure_loaded?(mod) and function_exported?(mod, :fetch_public_key, 1),
      do: mod.fetch_public_key(config),
      else: mod.get_public_key(config)
  end

  def field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  def field(_, _), do: nil
  defp token(s) when is_binary(s), do: case_token(String.trim(s))
  defp token(_), do: nil
  defp case_token(""), do: nil
  defp case_token(s), do: s

  def extract_native_token(s),
    do: token(s) || token(field(s, :registrationId)) || token(field(s, :token))

  defp web?(s) do
    keys = field(s, :keys)
    endpoint = field(s, :endpoint)

    is_binary(endpoint) and endpoint != "" and is_binary(field(keys, :p256dh)) and
      is_binary(field(keys, :auth))
  end

  def resolve_device_platform(target) do
    s = field(target, :pushSubscription)
    explicit = String.downcase(field(target, :pushPlatform) || "")
    registration = field(s, :registrationType)

    cond do
      explicit in ~w(web fcm apn) -> explicit
      web?(s) -> "web"
      is_binary(registration) and String.upcase(registration) == "FCM" -> "fcm"
      is_binary(field(s, :registrationId)) -> "apn"
      true -> "web"
    end
  end

  def send_to_device(target, payload, opts \\ nil) do
    subscription = field(target, :pushSubscription)

    case resolve_device_platform(target) do
      "web" ->
        unless web?(subscription),
          do:
            raise("Invalid Web Push subscription: expected { endpoint, keys: { p256dh, auth } }.")

        send(subscription, payload, opts)

      platform ->
        id =
          extract_native_token(subscription) ||
            raise(
              "Invalid #{String.upcase(platform)} push subscription: expected a non-empty registrationId or token string."
            )

        Capture.invoke(native_provider!(platform), :send, [id, payload, opts])
    end
  end

  def settle(row, fun) do
    Map.put(row, :result, fun.())
  rescue
    error -> Map.put(row, :error, error)
  end

  def send_to_devices(targets, payload, opts \\ nil) do
    targets
    |> Task.async_stream(
      fn target ->
        settle(%{target: target, platform: resolve_device_platform(target)}, fn ->
          send_to_device(target, payload, opts)
        end)
      end,
      timeout: :infinity
    )
    |> Enum.map(fn {:ok, row} -> row end)
  end
end

defmodule Molecule.Push.Capture do
  @behaviour Molecule.Push
  alias Molecule.Push
  import Molecule.Capture, only: [invoke: 3, dispatch: 5]
  @impl true
  def configure(opts, config), do: if(opts[:real], do: invoke(opts[:real], :configure, [config]))
  @impl true
  def send(opts, s, p, o) do
    data = %{subscription: s, payload: p}

    event = %{
      type: "push",
      recipient: Push.field(s, :endpoint),
      summary: Push.field(p, :title),
      payload: if(o, do: Map.put(data, :options, o), else: data)
    }

    dispatch(opts[:real], :send, [s, p, o], event, fn _ ->
      %{statusCode: 201, headers: %{}, body: ""}
    end)
  end

  @impl true
  def send_many(opts, subscriptions, payload, options) do
    for s <- subscriptions,
        do: Push.settle(%{subscription: s}, fn -> send(opts, s, payload, options) end)
  end

  @impl true
  def generate_vapid_keys(opts) do
    if opts[:real],
      do: invoke(opts[:real], :generate_vapid_keys, []),
      else:
        raise(
          "api-push-capture (intercept-only mode) cannot generate VAPID keys — there is no real push transport behind it. Wrap a real provider instead (createPushCaptureProvider(realProvider)), or generate keys once with web-push's generateVapidKeys() and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY."
        )
  end

  @impl true
  def get_public_key(opts),
    do:
      (opts[:real] && invoke(opts[:real], :get_public_key, [])) ||
        System.get_env("VAPID_PUBLIC_KEY")

  @impl true
  def fetch_public_key(opts) do
    with {mod, c} <- opts[:real],
         true <- Code.ensure_loaded?(mod) and function_exported?(mod, :fetch_public_key, 1) do
      mod.fetch_public_key(c)
    else
      _ -> get_public_key(opts)
    end
  end
end
