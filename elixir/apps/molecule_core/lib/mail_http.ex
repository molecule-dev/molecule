defmodule Molecule.Email.HTTP do
  @moduledoc false
  defmodule Error do
    defexception [:message, :status, :status_code, :error_key]
  end

  def fail(msg), do: raise(Error, message: msg)

  def line(value, type \\ "addresses") do
    if String.contains?(value, ["\r", "\n", <<0>>]),
      do: fail("Email #{type} must fit on one line")

    value
  end

  def raw(%{address: email}), do: line(email)
  def raw(v) when is_binary(v), do: line(v)
  def raw(_), do: fail("Missing email address")
  def compact(data), do: Map.reject(data, fn {_, v} -> v in [nil, [], ""] end)

  def credential(opts, option, key, package) do
    value = opts[option] || System.get_env(key)

    if value in [nil, ""] do
      definition =
        Molecule.Secrets.definition(key) ||
          Enum.find(
            Molecule.Secrets.declarations("@molecule/api-emails-" <> package),
            &(&1["key"] == key)
          )

      info = Molecule.Secrets.not_configured(key, "email sending", definition)

      raise Error,
        message: info["message"],
        status_code: info["statusCode"],
        error_key: info["errorKey"]
    end

    value
  end

  def send_request(opts, args) do
    request =
      [method: :post, retry: false, redirect: false, receive_timeout: opts[:timeout] || 10000] ++
        Keyword.take(opts, [:plug]) ++ args

    case Req.request(Molecule.Services.connection(request)) do
      {:ok, response} -> response
      {:error, _} -> fail("Email delivery failed")
    end
  end

  def check(%{status: status} = response) when status in 200..299, do: response

  def check(%{status: status}),
    do: raise(Error, status: status, message: Plug.Conn.Status.reason_phrase(status))

  def error(kind, label, e) do
    prepare =
      label == "Mailgun" and
        (String.starts_with?(e.message, "Email addresses") or
           String.starts_with?(e.message, "Email subjects") or
           e.message == "Missing email address")

    name =
      cond do
        prepare -> "EmailMessageError"
        e.status -> label <> "Http" <> to_string(e.status)
        true -> label <> "Error"
      end

    Molecule.Analytics.track_bond_failure(%{
      bond: "emails-" <> kind,
      operation: if(prepare, do: "prepare", else: "send"),
      error: %{name: name}
    })

    {:error, e}
  end
end

defmodule Molecule.Email.SendGrid do
  @behaviour Molecule.Email
  alias Molecule.Email.HTTP

  defp address(%{name: name} = a) when is_binary(name),
    do: HTTP.compact(%{email: HTTP.raw(a), name: HTTP.line(name)})

  defp address(a), do: %{email: HTTP.raw(a)}

  defp attachment(a) do
    unless is_binary(a[:content]),
      do: HTTP.fail("Stream attachments are not supported by the SendGrid provider")

    HTTP.compact(%{
      content: Base.encode64(Molecule.Email.Attachment.bytes(a)),
      filename: a.filename,
      type: a[:contentType],
      disposition: if(a[:cid] in [nil, ""], do: "attachment", else: "inline"),
      contentId: a[:cid]
    })
  end

  @impl true
  def deliver(opts, m) do
    token = HTTP.credential(opts, :token, "SENDGRID_API_KEY", "sendgrid")
    subject = HTTP.line(m.subject, "subjects")

    content =
      for {k, type} <- [text: "text/plain", html: "text/html"],
          m[k] not in [nil, ""],
          do: %{type: type, value: m[k]}

    if content == [], do: HTTP.fail("SendGrid messages require text or HTML content")

    recipients =
      for k <- [:to, :cc, :bcc], m[k], into: %{}, do: {k, Enum.map(List.wrap(m[k]), &address/1)}

    sandbox = Keyword.get(opts, :test_mode, System.get_env("SENDGRID_TEST_MODE") == "true")

    data =
      HTTP.compact(%{
        from: address(m.from),
        personalizations: [recipients],
        subject: subject,
        content: content,
        reply_to: if(m[:replyTo], do: address(m.replyTo)),
        mail_settings: if(sandbox, do: %{sandbox_mode: %{enable: true}}),
        attachments: Enum.map(m[:attachments] || [], &attachment/1)
      })

    url =
      String.trim_trailing(
        opts[:base_url] || System.get_env("SENDGRID_BASE_URL", "https://api.sendgrid.com"),
        "/"
      ) <> "/v3/mail/send"

    res = HTTP.send_request(opts, url: url, auth: {:bearer, token}, json: data) |> HTTP.check()
    id = List.first(Req.Response.get_header(res, "x-message-id"))

    {:ok,
     HTTP.compact(%{
       accepted: Enum.map(recipients.to, & &1.email),
       messageId: id,
       response: to_string(res.status)
     })
     |> Map.put(:rejected, [])}
  rescue
    e in HTTP.Error -> HTTP.error("sendgrid", "SendGrid", e)
  end
end

defmodule Molecule.Email.Mailgun do
  @behaviour Molecule.Email
  alias Molecule.Email.HTTP

  defp address(%{name: name} = a) when is_binary(name) and name != "" do
    name = HTTP.line(name)

    label =
      cond do
        Regex.match?(~r/[^\x20-\x7e]/, name) ->
          "=?UTF-8?B?" <> Base.encode64(name) <> "?="

        Regex.match?(~r/[^a-zA-Z0-9 ]/, name) ->
          "\"" <> String.replace(name, ["\"", "\\"], &("\\" <> &1)) <> "\""

        true ->
          name
      end

    label <> " <" <> HTTP.raw(a) <> ">"
  end

  defp address(a), do: HTTP.raw(a)

  defp attachment(a) do
    inline = a[:cid] not in [nil, ""]
    filename = HTTP.line(if inline, do: a.cid, else: a.filename)
    type = HTTP.line(a[:contentType] || MIME.from_path(a.filename))

    {if(inline, do: "inline", else: "attachment"),
     {Molecule.Email.Attachment.bytes(a), filename: filename, content_type: type}}
  end

  defp endpoint(opts) do
    raw = opts[:host] || System.get_env("MAILGUN_API_HOST", "https://api.mailgun.net")
    url = if String.contains?(raw, "://"), do: raw, else: "https://" <> raw

    unless URI.parse(url).scheme in ["https", "http"],
      do: HTTP.fail("MAILGUN_API_HOST must be an HTTP or HTTPS endpoint")

    String.trim_trailing(url, "/")
  end

  @impl true
  def deliver(opts, m) do
    subject = HTTP.line(m.subject, "subjects")

    fields =
      for {key, label} <- [from: "from", to: "to", cc: "cc", bcc: "bcc", replyTo: "h:Reply-To"],
          m[key],
          do: {label, Enum.map_join(List.wrap(m[key]), ",", &address/1)}

    token = HTTP.credential(opts, :token, "MAILGUN_API_KEY", "mailgun")
    domain = HTTP.credential(opts, :domain, "MAILGUN_DOMAIN", "mailgun")
    unless Regex.match?(~r/^[a-z0-9.-]+$/i, domain), do: HTTP.fail("Invalid Mailgun domain")

    sandbox =
      Keyword.get(opts, :test_mode, System.get_env("MAILGUN_TEST_MODE") == "true") or
        Regex.match?(~r/^sandbox.*\.mailgun\.org$/i, domain)

    body = for key <- [:text, :html], m[key] not in [nil, ""], do: {to_string(key), m[key]}

    form =
      fields ++
        [{"subject", subject}] ++
        body ++
        if(sandbox, do: [{"o:testmode", "yes"}], else: []) ++
        Enum.map(m[:attachments] || [], &attachment/1)

    timeout =
      case Molecule.Config.number(System.get_env("MAILGUN_TIMEOUT_MS")) do
        n when is_number(n) and n > 0 -> ceil(n)
        _ -> 10000
      end

    res =
      HTTP.send_request(Keyword.put_new(opts, :timeout, timeout),
        url: endpoint(opts) <> "/v3/" <> domain <> "/messages",
        auth: {:basic, "api:" <> token},
        form_multipart: form
      )

    accepted = for k <- [:to, :cc, :bcc], a <- List.wrap(m[k]), do: HTTP.raw(a)

    if sandbox and res.status == 403 and Regex.match?(~r/sandbox/i, inspect(res.body)) do
      HTTP.error("mailgun", "Mailgun", HTTP.Error.exception(status: 403, message: "Forbidden"))

      {:ok,
       %{
         accepted: accepted,
         rejected: [],
         messageId:
           "<sandbox-#{System.system_time(:millisecond)}-#{String.slice(Ecto.UUID.generate(), 0, 8)}@#{domain}>",
         response: "sandbox-test-mode"
       }}
    else
      HTTP.check(res)
      data = if is_map(res.body), do: res.body, else: %{}

      {:ok,
       Map.merge(
         %{accepted: data["accepted"] || accepted, rejected: data["rejected"] || []},
         HTTP.compact(%{
           messageId: data["messageId"] || data["id"],
           response: data["response"] || data["message"]
         })
       )}
    end
  rescue
    e in HTTP.Error -> HTTP.error("mailgun", "Mailgun", e)
  end
end
