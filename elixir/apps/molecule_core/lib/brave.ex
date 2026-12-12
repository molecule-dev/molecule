defmodule Molecule.WebSearch.Brave do
  @behaviour Molecule.WebSearch
  alias Molecule.Hosted.AI

  defmodule Error do
    defexception [:message, :status]
  end

  def name, do: "brave"
  defp invalid(message), do: raise(Error, message: message, status: 0)

  defp truncate(value) do
    value
    |> String.codepoints()
    |> Enum.reduce_while({0, ""}, fn c, {n, acc} ->
      size = n + AI.units(c)
      if size > 200, do: {:halt, {n, acc}}, else: {:cont, {size, acc <> c}}
    end)
    |> elem(1)
  end

  @impl true
  def search(opts, query, options) do
    unless is_binary(query) and String.trim(query) != "",
      do: invalid(~s("query" must be non-empty text.))

    size = AI.units(query)
    if size > 400, do: invalid("The query is #{size} characters; the limit is 400.")
    count = (options["count"] || opts[:count] || 5) |> max(1) |> min(20)

    params = [
      {"q", query},
      {"count", count},
      {"country", options["country"] || opts[:country]},
      {"search_lang", options["searchLang"] || opts[:search_lang]}
    ]

    querystring =
      params
      |> Enum.reject(fn {_, v} -> v in [nil, ""] end)
      |> URI.encode_query()
      |> String.replace("~", "%7E")
      |> String.replace("%2A", "*")

    key = opts[:api_key] || System.get_env("BRAVE_SEARCH_API_KEY")

    if key in [nil, ""],
      do:
        invalid(
          "BRAVE_SEARCH_API_KEY is not set. Create a subscription at https://brave.com/search/api/ and put the key in the API .env."
        )

    url =
      String.trim_trailing(opts[:base_url] || "https://api.search.brave.com", "/") <>
        "/res/v1/web/search?" <> querystring

    args =
      [
        url: url,
        headers: [{"accept", "application/json"}, {"x-subscription-token", key}],
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: opts[:timeout_ms] || 15000
      ] ++ Keyword.take(opts, [:plug])

    %{status: status, body: body} = Req.request!(Molecule.Services.connection(args))

    unless status in 200..299,
      do:
        raise(Error,
          status: status,
          message: "Brave web search failed (#{status}): #{truncate(body)}"
        )

    case Jason.decode(body) do
      {:ok, data} ->
        results =
          for r <- data["web"]["results"] || [] do
            row = %{"title" => r["title"] || "", "url" => r["url"] || ""}

            if r["description"] in [nil, ""],
              do: row,
              else: Map.put(row, "description", r["description"])
          end

        %{"query" => data["query"]["original"] || query, "results" => results}

      _ ->
        raise Error, status: status, message: "Brave returned #{status} with a non-JSON body."
    end
  end
end
