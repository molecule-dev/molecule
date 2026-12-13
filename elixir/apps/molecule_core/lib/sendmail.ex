defmodule Molecule.Email.Sendmail do
  @moduledoc "Queue MIME messages through a local sendmail executable. Attachments are memory-only."
  @behaviour Molecule.Email
  defmodule Error do
    defexception [:message, :code]
  end

  def name, do: "sendmail"
  defp address(%{address: address}), do: address(address)

  defp address(s) do
    value =
      case Regex.run(~r/<([^<>]+)>\s*$/, s) do
        [_, v] -> v
        _ -> String.trim(s)
      end

    if String.starts_with?(value, "-") or String.contains?(value, ["\r", "\n", <<0>>, " "]) or
         value == "",
       do: raise(Error, message: "Sendmail requires valid envelope addresses.")

    value
  end

  defp list(m, k), do: Enum.map(List.wrap(m[k]), &address/1)

  defp safe(s) when is_binary(s) do
    if String.contains?(s, ["\r", "\n", <<0>>]), do: invalid()
    s
  end

  defp invalid, do: raise(Error, message: "Sendmail could not queue the message.")

  defp header(s) do
    if Regex.match?(~r/[^\x20-\x7e]/, safe(s)),
      do: "=?UTF-8?B?" <> Base.encode64(s) <> "?=",
      else: s
  end

  defp attachment(a) do
    unless is_binary(a[:content]) and !a[:path] and !a[:href], do: invalid()
    [type, sub] = String.split(safe(a[:contentType] || "application/octet-stream"), "/", parts: 2)
    file = safe(a.filename)

    body =
      case a[:encoding] do
        "base64" -> Base.decode64!(a.content, padding: false)
        "hex" -> Base.decode16!(a.content, case: :mixed)
        _ -> a.content
      end

    headers = [{"Content-Transfer-Encoding", "base64"}]
    # gen_smtp omits the default text/plain header, including the attachment name.
    headers =
      if {type, sub} == {"text", "plain"} do
        escaped = String.replace(file, [<<92>>, <<34>>], &(<<92>> <> &1))
        [{"Content-Type", "text/plain; name=" <> <<34>> <> escaped <> <<34>>} | headers]
      else
        headers
      end

    headers = if a[:cid], do: [{"Content-ID", "<" <> safe(a.cid) <> ">"} | headers], else: headers

    {type, sub, headers,
     %{
       disposition: if(a[:cid], do: "inline", else: "attachment"),
       disposition_params: [{"filename", file}],
       content_type_params: [{"name", file}]
     }, body}
  end

  @doc false
  def mime(m, headers) do
    parts =
      for {key, sub} <- [text: "plain", html: "html"], m[key] do
        {"text", sub, [], %{content_type_params: [{"charset", "utf-8"}]}, m[key]}
      end

    message =
      case parts do
        [] -> {"text", "plain", [], %{}, ""}
        [p] -> p
        _ -> {"multipart", "alternative", [], %{}, parts}
      end

    entity =
      case Enum.map(m[:attachments] || [], &attachment/1) do
        [] -> message
        other -> {"multipart", "mixed", [], %{}, [message | other]}
      end

    entity |> put_elem(2, headers) |> :mimemail.encode() |> String.replace("\r\n", "\n")
  end

  defp signal_name(1), do: "SIGHUP"
  defp signal_name(2), do: "SIGINT"
  defp signal_name(3), do: "SIGQUIT"
  defp signal_name(6), do: "SIGABRT"
  defp signal_name(9), do: "SIGKILL"
  defp signal_name(11), do: "SIGSEGV"
  defp signal_name(13), do: "SIGPIPE"
  defp signal_name(14), do: "SIGALRM"
  defp signal_name(15), do: "SIGTERM"
  defp signal_name(n), do: "SIG#{n}"

  defp os_error(code),
    do: raise(Error, code: code, message: "Sendmail could not be started (#{code}).")

  defp validate_path(path) do
    case File.stat(path) do
      {:ok, %{type: :regular, mode: mode}} when Bitwise.band(mode, 0o111) != 0 -> :ok
      {:ok, _} -> os_error("EACCES")
      {:error, reason} -> os_error(String.upcase(to_string(reason)))
    end
  end

  defp queue(path, args, data) do
    dir = Path.join(System.tmp_dir!(), "sendmail-" <> Ecto.UUID.generate())
    File.mkdir!(dir)
    file = Path.join(dir, "message")

    try do
      File.chmod!(dir, 0o700)
      File.write!(file, data, [:exclusive])
      # Pass only positional arguments to the fixed program and close stdin at EOF.
      case System.cmd("/bin/sh", ["-c", ~S(exec "$@" < "$0" >/dev/null 2>&1), file, path | args]) do
        {_, 0} ->
          :ok

        {_, n} when n > 128 ->
          sig = signal_name(n - 128)
          raise Error, message: "Sendmail was terminated by #{sig}."

        {_, n} ->
          raise Error, message: "Sendmail exited with status #{n}."
      end
    after
      File.rm(file)
      File.rmdir(dir)
    end
  end

  @impl true
  def deliver(opts, m) do
    path = opts[:path] || System.get_env("SENDMAIL_PATH", "/usr/sbin/sendmail")
    from = address(m.from)
    to = list(m, :to)
    cc = list(m, :cc)
    recipients = Enum.uniq(to ++ cc ++ list(m, :bcc))
    if recipients == [], do: invalid()
    validate_path(path)
    id = "<" <> Ecto.UUID.generate() <> "@" <> List.last(String.split(from, "@")) <> ">"

    headers = [
      {"From", from},
      {"To", Enum.join(to, ", ")},
      {"Subject", header(m.subject)},
      {"Message-ID", id}
    ]

    headers = if cc == [], do: headers, else: [{"Cc", Enum.join(cc, ", ")} | headers]
    headers = if m[:replyTo], do: [{"Reply-To", address(m.replyTo)} | headers], else: headers
    queue(path, ["-i", "-f", from | recipients], mime(m, headers))

    {:ok,
     %{
       accepted: recipients,
       rejected: [],
       messageId: id,
       response: "Messages queued for delivery"
     }}
  rescue
    e ->
      Molecule.Analytics.track_bond_failure(%{
        bond: "emails-sendmail",
        operation: "send",
        error: %{name: "SendmailError"}
      })

      {:error,
       if(is_struct(e, Error),
         do: e,
         else: %Error{message: "Sendmail could not queue the message."}
       )}
  end
end
