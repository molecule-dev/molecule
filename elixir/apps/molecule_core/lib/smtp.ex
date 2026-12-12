defmodule Molecule.SMTP do
  @moduledoc "SMTP connection settings, delivery, error classification and credential redaction."
  @derive {Inspect, only: [:closed]}
  defstruct [:options, :transport, :closed]

  defmodule Error do
    defexception [:code, :response_code, :message]
  end

  defp invalid(msg), do: raise(Error, code: "invalid-config", message: msg)

  defp validate(c) do
    cond do
      not is_map(c) ->
        invalid("SmtpConfig is required")

      not is_binary(c["host"]) or c["host"] == "" ->
        invalid("SmtpConfig.host must be a non-empty string")

      not is_number(c["port"]) or c["port"] <= 0 ->
        invalid("SmtpConfig.port must be a positive number")

      is_nil(c["auth"]) ->
        :ok

      not is_map(c["auth"]) ->
        invalid("SmtpConfig.auth must be an object or null")

      not is_binary(c["auth"]["user"]) ->
        invalid("SmtpConfig.auth.user must be a string")

      not is_binary(c["auth"]["pass"]) and not is_binary(c["auth"]["accessToken"]) ->
        invalid("SmtpConfig.auth requires either `pass` or `accessToken`")

      true ->
        :ok
    end
  end

  def build_transport_options(c) do
    opts = %{
      "host" => c["host"],
      "port" => c["port"],
      "secure" => c["secure"] === true,
      "requireTLS" => c["requireTLS"] === true,
      "connectionTimeout" => c["connectionTimeoutMs"] || 30000,
      "socketTimeout" => c["socketTimeoutMs"] || 30000,
      "greetingTimeout" => c["greetingTimeoutMs"] || 30000
    }

    case c["auth"] do
      nil ->
        opts

      %{"accessToken" => token, "user" => user} ->
        Map.put(opts, "auth", %{"type" => "OAuth2", "accessToken" => token, "user" => user})

      auth ->
        Map.put(opts, "auth", Map.take(auth, ~w(user pass)))
    end
  end

  def connect_smtp(config, transport \\ &Molecule.SMTP.Transport.call/3) do
    validate(config)
    opts = build_transport_options(config)
    %__MODULE__{options: opts, transport: transport, closed: :atomics.new(1, [])}
  end

  defp clean(opts, msg) do
    auth = opts["auth"]
    secret = auth["accessToken"] || auth["pass"]

    if secret in [nil, ""] do
      msg
    else
      user = auth["user"]

      values =
        [
          secret,
          Base.encode64(secret),
          Base.encode64(<<0>> <> user <> <<0>> <> secret),
          Base.encode64("user=#{user}\x01auth=Bearer #{secret}\x01\x01")
        ]
        |> Enum.sort_by(&byte_size/1, :desc)

      marker = if String.contains?("[REDACTED]", values), do: "", else: "[REDACTED]"
      Enum.reduce(values, msg, &String.replace(&2, &1, marker))
    end
  end

  defp normalize(opts, e, default) do
    msg = clean(opts, e[:message] || "SMTP error")
    status = e[:responseCode]

    {code, text} =
      cond do
        e[:code] == "EAUTH" or status in [530, 535] ->
          {"auth-failed", "SMTP authentication failed."}

        e[:code] in ~w(ECONNECTION ECONNREFUSED ENOTFOUND EDNS ESOCKET) ->
          {"connection-failed", msg}

        e[:code] in ~w(ETIMEDOUT ETIME) ->
          {"timeout", msg}

        e[:code] == "ETLS" or Regex.match?(~r/STARTTLS/i, msg) ->
          {"tls-required", msg}

        true ->
          {default, msg}
      end

    raise Error, code: code, message: text, response_code: status
  end

  defp invoke(client, op, arg, default) do
    case if(:atomics.get(client.closed, 1) == 0, do: {client.options, client.transport}) do
      nil when op == :close ->
        :ok

      nil ->
        raise Error, code: "disconnected", message: "SMTP client is disconnected."

      {opts, transport} ->
        case transport.(opts, op, arg) do
          {:error, error} ->
            normalize(opts, error, default)

          {:ok, info} when op == :send_mail ->
            %{
              "messageId" => info["messageId"] || "",
              "response" => clean(opts, info["response"] || ""),
              "accepted" => addresses(info["accepted"]),
              "rejected" => addresses(info["rejected"])
            }

          :ok when op == :close ->
            :atomics.put(client.closed, 1, 1)

          :ok ->
            :ok
        end
    end
  end

  defp addresses(rows),
    do: for(row <- rows || [], do: if(is_binary(row), do: row, else: row["address"]))

  def verify(client), do: invoke(client, :verify, nil, "connection-failed")
  def disconnect(client), do: invoke(client, :close, nil, "disconnected")

  def send_mail(client, message) do
    arg = Map.take(message, ~w(from to cc bcc subject text html replyTo attachments headers))
    invoke(client, :send_mail, arg, "send-failed")
  end
end

defmodule Molecule.SMTP.Transport do
  @moduledoc false
  def call(_, :close, _), do: :ok

  def call(opts, op, msg) do
    host = String.to_charlist(opts["host"])

    ssl = [
      verify: :verify_peer,
      cacerts: :public_key.cacerts_get(),
      server_name_indication: host,
      customize_hostname_check: [match_fun: :public_key.pkix_verify_hostname_match_fun(:https)]
    ]

    net = [
      :binary,
      packet: :line,
      packet_size: 16384,
      active: false,
      send_timeout: opts["socketTimeout"]
    ]

    {mod, options} = if opts["secure"], do: {:ssl, net ++ ssl}, else: {:gen_tcp, net}
    socket = ok(mod.connect(host, trunc(opts["port"]), options, opts["connectionTimeout"]))

    try do
      conn = {mod, socket, opts["socketTimeout"]}
      expect({mod, socket, opts["greetingTimeout"]}, [220])
      caps = command(conn, "EHLO localhost", [250])

      cond do
        mod == :gen_tcp and String.contains?(caps, "STARTTLS") ->
          command(conn, "STARTTLS", [220])
          tls = ok(:ssl.connect(socket, ssl, opts["connectionTimeout"]))

          try do
            secure = {:ssl, tls, opts["socketTimeout"]}
            run(secure, command(secure, "EHLO localhost", [250]), opts, op, msg)
          after
            :ssl.close(tls)
          end

        mod == :gen_tcp and (opts["requireTLS"] or not is_nil(opts["auth"])) ->
          throw({:smtp, %{code: "ETLS", message: "STARTTLS required"}})

        true ->
          run(conn, caps, opts, op, msg)
      end
    after
      mod.close(socket)
    end
  catch
    {:smtp, error} -> {:error, error}
  end

  defp ok({:ok, result}), do: result
  defp ok(:ok), do: :ok

  defp ok({:error, reason}) do
    code = if reason == :timeout, do: "ETIMEDOUT", else: "ESOCKET"

    throw(
      {:smtp,
       %{
         code: code,
         message: if(is_atom(reason), do: Atom.to_string(reason), else: "SMTP connection failed")
       }}
    )
  end

  defp reply({mod, socket, timeout} = conn, lines \\ []) do
    if length(lines) > 100, do: throw({:smtp, %{message: "Invalid SMTP reply"}})

    case ok(mod.recv(socket, 0, timeout)) do
      <<_::binary-size(3), ?-, _::binary>> = line ->
        reply(conn, [line | lines])

      <<code::binary-size(3), _::binary>> = line ->
        case Integer.parse(code) do
          {status, ""} ->
            {status,
             [line | lines] |> Enum.reverse() |> IO.iodata_to_binary() |> String.trim_trailing()}

          _ ->
            throw({:smtp, %{message: "Invalid SMTP reply"}})
        end

      _ ->
        throw({:smtp, %{message: "Invalid SMTP reply"}})
    end
  end

  defp expect(conn, codes) do
    {status, msg} = reply(conn)
    if status not in codes, do: throw({:smtp, %{responseCode: status, message: msg}})
    msg
  end

  defp command({mod, socket, _} = conn, text, codes) do
    ok(mod.send(socket, [text, "\r\n"]))
    expect(conn, codes)
  end

  defp run(conn, caps, opts, op, msg) do
    if auth = opts["auth"] do
      user = auth["user"]

      cond do
        token = auth["accessToken"] ->
          command(
            conn,
            "AUTH XOAUTH2 " <> Base.encode64("user=#{user}\x01auth=Bearer #{token}\x01\x01"),
            [235]
          )

        String.contains?(caps, "PLAIN") ->
          command(conn, "AUTH PLAIN " <> Base.encode64(<<0>> <> user <> <<0>> <> auth["pass"]), [
            235
          ])

        true ->
          command(conn, "AUTH LOGIN", [334])
          command(conn, Base.encode64(user), [334])
          command(conn, Base.encode64(auth["pass"]), [235])
      end
    end

    result = if op == :verify, do: :ok, else: deliver(conn, msg)
    {mod, socket, _} = conn
    mod.send(socket, "QUIT\r\n")
    result
  end

  defp line(s) do
    if !is_binary(s) or String.contains?(s, ["\r", "\n", <<0>>]),
      do: throw({:smtp, %{message: "Invalid SMTP header"}})

    s
  end

  defp address(s) do
    addr =
      case Regex.run(~r/<([^<>]+)>\s*$/, line(s)) do
        [_, email] -> email
        _ -> String.trim(s)
      end

    if String.contains?(addr, ["<", ">", " "]),
      do: throw({:smtp, %{message: "Invalid SMTP address"}})

    addr
  end

  defp attachment(a) do
    content =
      case a do
        %{"content" => c} when is_binary(c) ->
          c

        %{"path" => path} when is_binary(path) ->
          case File.read(path) do
            {:ok, bytes} -> bytes
            _ -> throw({:smtp, %{message: "Cannot read attachment"}})
          end

        _ ->
          throw({:smtp, %{message: "Invalid attachment"}})
      end

    %{
      filename: line(a["filename"]),
      content: content,
      contentType: a["contentType"] || MIME.from_path(a["filename"])
    }
  end

  defp deliver(conn, m) do
    from = address(m["from"])
    all = for k <- ~w(to cc bcc), v <- List.wrap(m[k]), do: address(v)
    id = "<" <> Ecto.UUID.generate() <> "@" <> List.last(String.split(from, "@")) <> ">"

    headers = [
      {"From", line(m["from"])},
      {"Subject", line(m["subject"] || "")},
      {"Message-ID", id}
    ]

    dest =
      for {key, label} <- [{"to", "To"}, {"cc", "Cc"}, {"replyTo", "Reply-To"}],
          m[key],
          do: {label, Enum.map_join(List.wrap(m[key]), ", ", &line/1)}

    extra =
      for {key, values} <- m["headers"] || %{}, v <- List.wrap(values) do
        unless Regex.match?(~r/^[a-zA-Z0-9-]+$/, key) and String.downcase(key) != "bcc",
          do: throw({:smtp, %{message: "Invalid SMTP header"}})

        {key, line(v)}
      end

    attrs = %{
      text: m["text"],
      html: m["html"],
      attachments: Enum.map(m["attachments"] || [], &attachment/1)
    }

    bytes =
      Molecule.Email.Sendmail.mime(attrs, headers ++ dest ++ extra)
      |> String.replace(~r/^\./m, "..")
      |> String.replace("\n", "\r\n")

    command(conn, "MAIL FROM:<" <> from <> ">", [250])

    {accepted, rejected} =
      Enum.split_with(Enum.uniq(all), fn to ->
        try do
          command(conn, "RCPT TO:<" <> to <> ">", [250, 251, 252])
          true
        catch
          {:smtp, %{responseCode: code}} when code in 400..599 and code not in [530, 535] -> false
        end
      end)

    if accepted == [], do: throw({:smtp, %{message: "No recipients accepted"}})
    command(conn, "DATA", [354])
    response = command(conn, [bytes, "\r\n."], [250])

    {:ok,
     %{"messageId" => id, "accepted" => accepted, "rejected" => rejected, "response" => response}}
  end
end
