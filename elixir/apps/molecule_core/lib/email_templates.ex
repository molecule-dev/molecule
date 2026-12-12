defmodule Molecule.EmailTemplates do
  @moduledoc "Ordered template overrides and context-sensitive rendering for the email bond."
  use Agent
  alias Molecule.{Email, Bond}
  @file Path.expand("../priv/email-templates.json", __DIR__)
  @external_resource @file
  @catalog Jason.decode!(File.read!(@file))
  @defaults @catalog["templates"]
  @keys @catalog["keys"]
  @order ~w(subscriptionStarted subscriptionRenewed subscriptionCanceled paymentFailed usageLimitWarning trialEnding)
  @entities %{"&" => "&amp;", "<" => "&lt;", ">" => "&gt;", "\"" => "&quot;", "'" => "&#39;"}
  @code ~w(script style xmp iframe noembed noframes plaintext)
  @urls ~w(href src action formaction poster background cite longdesc usemap data srcset ping xlink:href)
  @tag ~r/<\s*(\/?)\s*([a-z][a-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/i
  @quoted ~r/([^\s"'>\/=]+)\s*=\s*(["'])((?:(?!\2)[\s\S])*)$/
  @bare ~r/([^\s"'>\/=]+)\s*=\s*([^\s>]*)$/
  def start_link(_), do: Agent.start_link(fn -> [] end, name: __MODULE__)
  def keys, do: @keys
  def register_template(template), do: register_templates([template])

  def register_templates(templates) do
    Agent.update(__MODULE__, fn current ->
      Enum.reduce(templates, current, fn t, items ->
        k = Map.fetch!(t, "key")
        List.keystore(items, k, 0, {k, t})
      end)
    end)
  end

  def clear_registry, do: Agent.update(__MODULE__, fn _ -> [] end)

  def get_template(key),
    do:
      Agent.get(__MODULE__, fn items ->
        elem(List.keyfind(items, key, 0, {key, @defaults[key]}), 1)
      end)

  def list_templates do
    overrides = Agent.get(__MODULE__, & &1)

    defaults =
      for name <- @order,
          key = @keys[name],
          !List.keymember?(overrides, key, 0),
          do: Map.fetch!(@defaults, key)

    Enum.map(overrides, &elem(&1, 1)) ++ defaults
  end

  def send_template(key, opts) do
    t =
      get_template(key) ||
        raise(ArgumentError, ~s(sendTemplate: no template registered with key "#{key}".))

    message =
      render_template(t, opts[:variables] || %{}, opts[:locale])
      |> Map.merge(Map.take(opts, [:from, :to, :cc, :bcc, :replyTo]))
      |> Map.merge(%{subjectKey: t["subjectKey"], textKey: t["textKey"], htmlKey: t["htmlKey"]})
      |> Map.reject(fn {_, v} -> is_nil(v) end)

    Email.send_mail(message)
  end

  def render_template(template, variables \\ %{}, locale \\ nil) do
    fields = [
      {:subject, "subjectKey", "defaultSubject"},
      {:text, "textKey", "defaultText"},
      {:html, "htmlKey", "defaultHtml"}
    ]

    for {kind, key, default} <- fields, template[key], into: %{} do
      base = template[default] || template["defaultText"]

      text =
        case Bond.get("i18n") do
          nil ->
            base

          {module, ref} ->
            module.t(ref, template[key], %{}, %{defaultValue: base, locale: locale})
        end

      {kind, fill(text, variables, kind)}
    end
  end

  defp fill(text, vars, kind) do
    # Substitute once, so placeholders inside variable values stay literal.
    pieces = Regex.split(~r/\{\{\s*\w+\s*\}\}/, text, include_captures: true, trim: false)

    {output, _} =
      Enum.reduce(pieces, {[], ""}, fn part, {output, prefix} ->
        case Regex.run(~r/^\{\{\s*(\w+)\s*\}\}$/, part) do
          [_, key] ->
            if Map.has_key?(vars, key) do
              value = shown(vars[key])
              encoded = if kind == :html, do: html(value, prefix), else: value
              {[encoded | output], prefix <> "marker"}
            else
              {output, prefix}
            end

          _ ->
            {[part | output], prefix <> part}
        end
      end)

    output |> Enum.reverse() |> IO.iodata_to_binary()
  end

  defp shown(nil), do: ""
  defp shown(%DateTime{} = dt), do: shown(DateTime.to_date(dt))
  defp shown(%Date{} = date), do: "#{date.month}/#{date.day}/#{date.year}"
  defp shown(v) when is_binary(v), do: v
  defp shown(v) when is_float(v) and trunc(v) == v, do: to_string(trunc(v))
  defp shown(v), do: Jason.encode!(v)
  defp escape(value), do: Regex.replace(~r/[&<>"']/, value, &Map.fetch!(@entities, &1))

  defp html(value, prefix) do
    tag = String.split(prefix, "<") |> List.last()

    if !String.contains?(prefix, "<") or Regex.match?(~r/^(?:"[^"]*"|'[^']*'|[^>"'])*>/, tag) do
      case List.last(Regex.scan(@tag, prefix)) do
        [_, "", name, _] -> if String.downcase(name) in @code, do: "", else: escape(value)
        _ -> escape(value)
      end
    else
      case Regex.run(@quoted, tag) || Regex.run(@bare, tag) do
        [_, attr, _, start] ->
          attribute(value, attr, start)

        [_, attr, start] ->
          Regex.replace(~r/[\s`=]/u, attribute(value, attr, start), fn <<cp::utf8>> ->
            "&#" <> to_string(cp) <> ";"
          end)

        _ ->
          ""
      end
    end
  end

  defp attribute(value, attr, start) do
    scheme = Regex.run(~r/^([a-z][a-z0-9+.-]*):/i, String.replace(value, ~r/[\x00-\x20]/, ""))

    if start == "" && String.downcase(attr) in @urls && scheme &&
         String.downcase(List.last(scheme)) not in ~w(http https mailto tel),
       do: "#",
       else: escape(value)
  end
end
