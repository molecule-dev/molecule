defmodule Molecule.Email.Resend do
  @moduledoc "Resend JSON delivery with single-line headers and in-memory attachments."
  @behaviour Molecule.Email
  defmodule Error do
    defexception [:status_code, :error_key, :message, :status, :code, :body]
  end

  def name, do: "resend"
  defp raw(%{address: address}), do: address
  defp raw(s), do: s
  defp address(s) when is_binary(s), do: s

  defp address(a) do
    name = String.replace(a[:name] || "", ~r/[\r\n]+/, " ") |> String.trim()

    cond do
      name == "" ->
        a.address

      Regex.match?(~r/^[A-Za-z0-9 !#$%&'*+\-\/=?^_`{|}~.]*$/, name) ->
        name <> " <" <> a.address <> ">"

      true ->
        "\"" <> String.replace(name, ["\"", "\\"], &("\\" <> &1)) <> "\" <" <> a.address <> ">"
    end
  end

  defp addresses(field), do: Enum.map(List.wrap(field), &address/1)
  defp compact(m), do: Map.reject(m, fn {_, v} -> v in [nil, [], ""] end)
  defp fail(msg), do: raise(Error, message: msg)

  defp attachment(a) do
    unless is_binary(a.content),
      do: fail("Stream attachments are not supported by the Resend provider")

    data =
      case String.downcase(a[:encoding] || "") do
        x when x in ["base64", "base64url"] ->
          s =
            a.content
            |> String.replace("-", "+")
            |> String.replace("_", "/")
            |> String.replace(~r/[^a-zA-Z0-9+\/]/, "")

          Base.decode64!(s, padding: false)

        "hex" ->
          Base.decode16!(a.content, case: :mixed)

        x when x in ["latin1", "ascii", "binary"] ->
          for <<c::utf8 <- a.content>>, into: <<>>, do: <<c>>

        x when x in ["utf16le", "utf-16le", "ucs-2", "ucs2"] ->
          :unicode.characters_to_binary(a.content, :utf8, {:utf16, :little})

        _ ->
          a.content
      end

    Map.merge(
      %{content: Base.encode64(data), filename: a.filename},
      compact(%{content_type: a[:contentType], content_id: a[:cid]})
    )
  end

  defp missing(key) do
    definition =
      Molecule.Secrets.definition(key) ||
        Enum.find(
          Molecule.Secrets.declarations("@molecule/api-emails-resend"),
          &(&1["key"] == key)
        )

    info = Molecule.Secrets.not_configured(key, "email sending", definition)

    raise Error,
      message: info["message"],
      status_code: info["statusCode"],
      error_key: info["errorKey"]
  end

  defp prepare(opts, m) do
    token = opts[:token] || System.get_env("RESEND_API_KEY")
    if token in [nil, ""], do: missing("RESEND_API_KEY")

    from =
      if m[:from] && String.trim(raw(m.from)) != "",
        do: address(m.from),
        else: String.trim(opts[:from] || System.get_env("RESEND_FROM", ""))

    if from == "", do: missing("RESEND_FROM")

    fields =
      compact(%{
        text: m[:text],
        html: m[:html],
        cc: addresses(m[:cc]),
        bcc: addresses(m[:bcc]),
        reply_to: if(m[:replyTo], do: address(m.replyTo)),
        attachments: Enum.map(m[:attachments] || [], &attachment/1)
      })

    {token, Map.merge(fields, %{from: from, to: addresses(m.to), subject: m.subject})}
  end

  defp send_request(opts, token, payload) do
    values =
      [payload.from, payload.subject, payload[:reply_to] || ""] ++
        payload.to ++ (payload[:cc] || []) ++ (payload[:bcc] || [])

    if Enum.any?(values, &String.contains?(&1, ["\r", "\n"])),
      do: fail("Email addresses and subjects must fit on one line")

    url =
      String.trim_trailing(
        opts[:base_url] || System.get_env("RESEND_BASE_URL", "https://api.resend.com"),
        "/"
      ) <> "/emails"

    args =
      [
        url: url,
        method: :post,
        json: payload,
        auth: {:bearer, token},
        retry: false,
        redirect: false,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    case Req.request(Molecule.Services.connection(args)) do
      {:ok, %{status: status, body: body}} ->
        data =
          case Jason.decode(body) do
            {:ok, d} when is_map(d) -> d
            _ -> nil
          end

        if status in 200..299 do
          {to_string(status), if(is_binary(data["id"]), do: data["id"])}
        else
          code = if is_binary(data["name"]), do: data["name"]
          message = if is_binary(data["message"]), do: data["message"]

          detail =
            message ||
              if(String.trim(body) == "", do: "no response body", else: String.trim(body))

          suffix = if code in [nil, ""], do: "", else: " (#{code})"

          error_body =
            if data,
              do:
                Map.put(
                  compact(%{message: message, name: code}),
                  :statusCode,
                  if(is_number(data["statusCode"]), do: data["statusCode"])
                )

          raise Error,
            status: status,
            code: code,
            body: error_body,
            message: "Resend API error #{status}#{suffix}: #{detail}"
        end

      _ ->
        fail("Resend request failed.")
    end
  end

  @impl true
  def deliver(opts, m) do
    case attempt("prepare", fn -> prepare(opts, m) end) do
      {:error, _} = error ->
        error

      {token, payload} ->
        attempt("send", fn ->
          {status, id} = send_request(opts, token, payload)
          result = %{accepted: Enum.map(List.wrap(m.to), &raw/1), rejected: [], response: status}
          {:ok, if(id, do: Map.put(result, :messageId, id), else: result)}
        end)
    end
  end

  defp attempt(op, fun) do
    fun.()
  rescue
    e ->
      name =
        case {op, e} do
          {"prepare", _} -> "EmailConfigurationOrMessageError"
          {_, %Error{status: n}} when is_integer(n) -> "ResendHttp#{n}"
          _ -> "ResendError"
        end

      Molecule.Analytics.track_bond_failure(%{
        bond: "emails-resend",
        operation: op,
        error: %{name: name}
      })

      {:error, if(is_struct(e, Error), do: e, else: %Error{message: "Invalid email message."})}
  end
end
