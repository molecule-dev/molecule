defmodule Molecule.Uptime.Fetch do
  @moduledoc "Deadline-bound uptime probes. Each hop connects to a validated address with the original TLS hostname."
  @behaviour Molecule.Uptime
  alias Molecule.Uptime
  alias Mint.HTTP
  @max 1_000_000
  @agent "molecule-uptime-probe/1.0 (@molecule/api-uptime-fetch)"
  @redirects [301, 302, 303, 307, 308]
  @impl true
  def probe(opts, input) do
    case Uptime.validate(input) do
      %{"ok" => false, "message" => message} ->
        raise ArgumentError, message

      %{"spec" => spec} ->
        start = System.monotonic_time(:millisecond)
        timeout = trunc(spec["timeoutMs"])

        state = %{
          opts: opts,
          start: start,
          deadline: start + timeout,
          spec: spec,
          url: URI.new!(String.trim(spec["url"])),
          method: spec["method"],
          redirects: 0
        }

        hop(state)
    end
  end

  defp remaining(s), do: max(0, s.deadline - System.monotonic_time(:millisecond))

  defp base(s) do
    data = %{
      "checkedAt" => DateTime.to_iso8601(DateTime.utc_now(:millisecond)),
      "method" => s.method,
      "url" => s.spec["url"]
    }

    if s.redirects > 0,
      do: Map.merge(data, %{"redirects" => s.redirects, "finalUrl" => URI.to_string(s.url)}),
      else: data
  end

  defp fail(s, reason), do: Map.merge(base(s), %{"status" => "down", "message" => reason})
  defp timeout(s), do: fail(s, "Timed out after #{trunc(s.spec["timeoutMs"])}ms.")

  defp hop(s) do
    if remaining(s) == 0 do
      timeout(s)
    else
      task = Task.Supervisor.async_nolink(Molecule.Uptime.Tasks, fn -> request(s) end)

      case Task.yield(task, remaining(s)) || Task.shutdown(task, :brutal_kill) do
        nil ->
          timeout(s)

        {:ok, {:redirect, code, location}} ->
          redirect(s, code, location)

        {:ok, {:ok, res}} ->
          result(s, res)

        {:ok, {:error, :timeout}} ->
          timeout(s)

        {:ok, {:error, :refused}} ->
          host = if String.contains?(s.url.host, ":"), do: "[#{s.url.host}]", else: s.url.host
          fail(s, ~s("#{host}" does not resolve to a public address — refused.))

        {:ok, {:error, reason}} when is_atom(reason) ->
          fail(s, String.upcase(to_string(reason)))

        _ ->
          fail(s, "request failed")
      end
    end
  end

  defp redirect(s, code, location) do
    url = URI.merge(s.url, location)

    cond do
      url.scheme not in ~w(http https) ->
        fail(s, "Redirect to a non-http(s) URL (#{url.scheme}:) — refused.")

      is_nil(url.host) ->
        invalid(s, location)

      true ->
        hop(%{
          s
          | url: url,
            method: if(code == 303, do: "GET", else: s.method),
            redirects: s.redirects + 1
        })
    end
  rescue
    _ -> invalid(s, location)
  end

  defp invalid(s, location), do: fail(s, ~s(Redirect to an invalid URL: "#{location}".))

  defp address(host, opts) do
    result =
      if opts[:allow_private_targets] == true,
        do: List.first(Uptime.lookup(host)),
        else: Uptime.resolve(host, opts[:lookup] || (&Uptime.lookup/1))

    if result,
      do: :inet.parse_strict_address(String.to_charlist(result["address"])),
      else: {:error, :refused}
  rescue
    _ -> {:error, :refused}
  end

  defp request(s) do
    u = s.url
    scheme = if u.scheme == "https", do: :https, else: :http

    with {:ok, ip} <- address(u.host, s.opts),
         {:ok, conn} <-
           HTTP.connect(scheme, ip, u.port,
             hostname: u.host,
             protocols: [:http1],
             mode: :passive,
             transport_opts: [timeout: remaining(s)]
           ) do
      try do
        tls = if scheme == :https, do: tls(HTTP.get_socket(conn))

        headers = [
          {"user-agent", s.opts[:user_agent] || @agent},
          {"accept", "*/*"},
          {"connection", "close"}
        ]

        path =
          if(u.path in [nil, ""], do: "/", else: u.path) <>
            if(u.query, do: "?" <> u.query, else: "")

        case HTTP.request(conn, s.method, path, headers, nil) do
          {:ok, conn, _} ->
            read(conn, s, %{status: nil, headers: %{}, chunks: [], bytes: 0, tls: tls})

          {:error, _, e} ->
            {:error, e.reason}
        end
      after
        HTTP.close(conn)
      end
    else
      {:error, %{reason: r}} -> {:error, r}
      other -> other
    end
  end

  defp read(conn, s, acc) do
    case HTTP.recv(conn, 0, remaining(s)) do
      {:ok, next, events} ->
        case Enum.reduce_while(events, acc, &event(&1, &2, s)) do
          row when is_map(row) -> read(next, s, row)
          other -> other
        end

      {:error, _, e, _} ->
        {:error, e.reason}
    end
  end

  defp event({:status, _, code}, acc, _), do: {:cont, %{acc | status: code}}

  defp event({:headers, _, headers}, acc, s) do
    selected = Map.take(Map.new(headers), ~w(server content-length content-type location))

    if acc.status in @redirects && s.redirects < 3 && selected["location"] not in [nil, ""] do
      {:halt, {:redirect, acc.status, selected["location"]}}
    else
      {:cont, %{acc | headers: Map.merge(acc.headers, selected)}}
    end
  end

  defp event({:data, _, chunk}, acc, _) do
    length = min(@max - acc.bytes, byte_size(chunk))

    next = %{
      acc
      | bytes: acc.bytes + length,
        chunks: [binary_part(chunk, 0, length) | acc.chunks]
    }

    if next.bytes == @max, do: {:halt, {:ok, next}}, else: {:cont, next}
  end

  defp event({:done, _}, acc, _), do: {:halt, {:ok, acc}}
  defp event(_, acc, _), do: {:cont, acc}

  defp result(s, res) do
    elapsed = System.monotonic_time(:millisecond) - s.start
    obs = %{"httpStatus" => res.status, "latencyMs" => elapsed}

    obs =
      if text = s.spec["expectText"] do
        body = res.chunks |> Enum.reverse() |> IO.iodata_to_binary()
        Map.put(obs, "expectTextMatched", String.contains?(body, text))
      else
        obs
      end

    base(s)
    |> Map.merge(obs)
    |> Map.merge(Uptime.status(obs, s.spec))
    |> Map.merge(%{"redirects" => s.redirects, "bodyBytesRead" => res.bytes})
    |> optional("tls", res.tls)
    |> optional("headers", res.headers)
  end

  defp optional(data, _, v) when v in [nil, %{}], do: data
  defp optional(data, k, v), do: Map.put(data, k, v)

  defp tls(socket) do
    {:ok, der} = :ssl.peercert(socket)
    {:OTPCertificate, tbs, _, _} = :public_key.pkix_decode_cert(der, :otp)
    {:Validity, _, expires} = elem(tbs, 5)
    seconds = :pubkey_cert.time_str_2_gregorian_sec(expires)
    valid = seconds |> DateTime.from_gregorian_seconds({0, 3})

    %{
      "validTo" => DateTime.to_iso8601(valid),
      "daysRemaining" =>
        floor(DateTime.diff(valid, DateTime.utc_now(), :millisecond) / 86_400_000)
    }
    |> optional("subject", name(elem(tbs, 6), {2, 5, 4, 3}))
    |> optional("issuer", name(elem(tbs, 4), {2, 5, 4, 10}))
  rescue
    _ -> nil
  end

  defp name({:rdnSequence, names}, key) do
    Enum.find_value(List.flatten(names), fn
      {:AttributeTypeAndValue, ^key, {_, s}} -> to_string(s)
      {:AttributeTypeAndValue, ^key, s} -> to_string(s)
      _ -> nil
    end)
  end
end
