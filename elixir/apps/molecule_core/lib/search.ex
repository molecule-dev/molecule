defmodule Molecule.Search do
  use Molecule.Provider, "search"
end

defmodule Molecule.Search.Common do
  @moduledoc false
  def request(opts, path, args, allow \\ []) do
    nodes = opts[:nodes] || [Keyword.fetch!(opts, :url)]
    attempt(opts, path, args, allow, nodes, 0)
  end

  defp attempt(opts, path, args, allow, nodes, idx) do
    req =
      Keyword.merge(
        [
          base_url: Enum.at(nodes, rem(idx, length(nodes))),
          url: path,
          headers: opts[:headers] || [],
          receive_timeout: opts[:timeout] || 10000
        ],
        args
      )

    retries = opts[:retries] || 0

    case Molecule.Services.request(opts, req) do
      {:error, :unavailable} when idx < retries ->
        attempt(opts, path, args, allow, nodes, idx + 1)

      {:error, {:http, status}} when status >= 500 and idx < retries ->
        attempt(opts, path, args, allow, nodes, idx + 1)

      {:ok, result} ->
        result

      {:error, {:http, status}} ->
        if status in allow, do: nil, else: raise("Search operation failed: HTTP #{status}")

      {:error, reason} ->
        raise "Search operation failed: #{inspect(reason)}"
    end
  end

  def segment(name) when is_binary(name) and byte_size(name) in 1..255 do
    unless Regex.match?(~r/^[a-zA-Z0-9_-]+\z/, name),
      do: raise(ArgumentError, "invalid index name")

    name
  end

  def document_id(id) when id not in [".", "..", ""], do: URI.encode(id, &URI.char_unreserved?/1)
  def stringify(nil), do: %{}
  def stringify(value), do: Jason.decode!(Jason.encode!(value))

  def docs(values),
    do: for(%{"id" => id, "document" => doc} <- stringify(values), do: Map.put_new(doc, "id", id))

  def query(text) when is_binary(text), do: query(%{text: text})

  def query(q) do
    q = stringify(q)
    p = q["page"] || 1
    n = q["perPage"] || 20

    unless is_integer(p) and is_integer(n) and p >= 1 and n >= 0,
      do: raise(ArgumentError, "Invalid search page or perPage")

    %{
      page: p,
      per_page: n,
      offset: (p - 1) * n,
      text: q["text"],
      filters: q["filters"],
      facets: q["facets"] || [],
      sort: Enum.map(q["sort"] || [], &(&1["field"] <> ":" <> &1["direction"])),
      marker: if(q["highlight"], do: Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)),
      start: System.monotonic_time(:millisecond)
    }
  end

  def put(m, _, v) when v in [nil, [], ""], do: m
  def put(m, k, v), do: Map.put(m, k, v)

  def filters(q, kind) do
    for {field, value} <- q.filters || %{} do
      unless Regex.match?(~r/^[\p{L}\p{N}_.-]+\z/u, field),
        do: raise(ArgumentError, "Invalid #{kind} filter field")

      case kind do
        "Meilisearch" ->
          field <> " = " <> Jason.encode!(to_string(value))

        "Typesense" when is_binary(value) ->
          if String.contains?(value, "`"),
            do: raise(ArgumentError, "Typesense string filters cannot contain backticks")

          field <> ":=`" <> value <> "`"

        _ ->
          field <> ":=" <> to_string(value)
      end
    end
  end

  # Typesense text_match can exceed the exact integer range of a JavaScript
  # Number. Serialize its shortest decimal representation as the SDK does.
  defp score(n) when is_integer(n) and n > 9_007_199_254_740_991 do
    n |> Kernel.*(1.0) |> Decimal.from_float() |> Decimal.to_integer()
  end

  defp score(n) when is_number(n), do: n
  defp score(_), do: 0

  def hit(document, id, score, marker, fields) do
    item = %{
      id: to_string(id || ""),
      score: score(score),
      document: document
    }

    highlights =
      for {k, v} <- fields, is_binary(v), not is_nil(marker), into: %{} do
        html =
          v
          |> String.replace("&", "&amp;")
          |> String.replace("<", "&lt;")
          |> String.replace(">", "&gt;")
          |> String.replace(marker <> "[", "<em>")
          |> String.replace(marker <> "]", "</em>")

        {k, [html]}
      end

    if map_size(highlights) > 0, do: Map.put(item, :highlights, highlights), else: item
  end

  def result(q, hits, total, facets) do
    put(
      %{
        hits: hits,
        total: total,
        page: q.page,
        perPage: q.per_page,
        processingTimeMs: System.monotonic_time(:millisecond) - q.start
      },
      :facets,
      facets
    )
  end

  def suggestion(doc, score, skip_private) do
    text =
      Enum.find_value(doc, "", fn {k, v} ->
        if k != "id" and is_binary(v) and not (skip_private and String.starts_with?(k, "_")),
          do: v
      end)

    %{text: text, score: score(score)}
  end
end

defmodule Molecule.Search.Meilisearch do
  @behaviour Molecule.Search
  import Molecule.Search.Common

  def new(opts \\ []) do
    timeout = Keyword.get(opts, :task_timeout_ms, 30000)
    if timeout < 0, do: raise(ArgumentError, "Meilisearch task timeout cannot be negative")
    token = opts[:api_key] || System.get_env("MEILISEARCH_API_KEY", "")

    {__MODULE__,
     [
       url: opts[:host] || System.get_env("MEILISEARCH_URL", "http://localhost:7700"),
       headers: if(token == "", do: [], else: [{"authorization", "Bearer " <> token}]),
       task_timeout_ms: timeout
     ]}
  end

  defp base(name), do: "/indexes/" <> segment(name)
  @impl true
  def create_index(opts, name, schema) do
    submit(opts, "/indexes", [method: :post, json: %{uid: segment(name), primaryKey: "id"}], true)
    schema = stringify(schema)

    for field <- ~w(searchable filterable sortable),
        values = schema[field <> "Fields"],
        values not in [nil, []] do
      submit(opts, base(name) <> "/settings/#{field}-attributes", method: :put, json: values)
    end

    :ok
  end

  @impl true
  def delete_index(opts, name), do: submit(opts, base(name), method: :delete)
  @impl true
  def index(opts, name, id, document),
    do:
      submit(opts, base(name) <> "/documents?primaryKey=id",
        method: :post,
        json: [Map.put_new(stringify(document), "id", id)]
      )

  @impl true
  def bulk_index(opts, name, values) do
    if values != [],
      do:
        submit(opts, base(name) <> "/documents?primaryKey=id", method: :post, json: docs(values))

    %{indexed: length(values), failed: 0, errors: %{}}
  rescue
    e ->
      %{
        indexed: 0,
        failed: length(values),
        errors: Map.new(stringify(values), &{&1["id"], Exception.message(e)})
      }
  end

  @impl true
  def delete(opts, name, id),
    do: submit(opts, base(name) <> "/documents/" <> document_id(id), method: :delete)

  @impl true
  def get_document(opts, name, id) do
    if doc =
         request(
           Keyword.put(opts, :missing_code, "document_not_found"),
           base(name) <> "/documents/" <> document_id(id),
           []
         ),
       do: Map.delete(doc, "id")
  end

  @impl true
  def suggest(opts, name, text, options) do
    o = stringify(options)

    body =
      put(
        %{q: text, limit: o["limit"] || 10, showRankingScore: true},
        :attributesToSearchOn,
        o["fields"]
      )

    response = request(opts, base(name) <> "/search", method: :post, json: body)
    Enum.map(response["hits"], &suggestion(&1, &1["_rankingScore"], true))
  end

  @impl true
  def search(opts, name, input) do
    q = query(input)

    params =
      %{q: q.text, limit: q.per_page, offset: q.offset, showRankingScore: true}
      |> put(:filter, filters(q, "Meilisearch"))
      |> put(:sort, q.sort)
      |> put(:facets, q.facets)

    m = q.marker

    body =
      if m,
        do:
          Map.merge(params, %{
            attributesToHighlight: ["*"],
            highlightPreTag: m <> "[",
            highlightPostTag: m <> "]"
          }),
        else: params

    response = request(opts, base(name) <> "/search", method: :post, json: body)

    hits =
      for row <- response["hits"] || [] do
        fields =
          for {k, v} <- row["_formatted"] || %{},
              is_binary(v),
              not is_nil(m),
              String.contains?(v, m <> "["),
              do: {k, v}

        doc =
          Map.drop(
            row,
            ~w(_rankingScore _rankingScoreDetails _formatted _matchesPosition _federation)
          )

        hit(doc, doc["id"], row["_rankingScore"], m, fields)
      end

    facets =
      if dist = response["facetDistribution"],
        do:
          Map.new(dist, fn {name, counts} ->
            {name, Enum.map(counts, fn {v, c} -> %{value: v, count: c} end)}
          end)

    result(q, hits, response["estimatedTotalHits"] || length(hits), facets)
  end

  defp submit(opts, path, args, existing \\ false) do
    %{"taskUid" => task} = request(opts, path, args)

    wait(
      opts,
      task,
      System.monotonic_time(:millisecond) + (opts[:task_timeout_ms] || 30000),
      existing
    )
  rescue
    e in RuntimeError ->
      if e.message == "Meilisearch did not complete its task.",
        do: reraise(e, __STACKTRACE__),
        else: raise("Meilisearch task request failed.")
  end

  defp wait(opts, id, until, existing) do
    if System.monotonic_time(:millisecond) > until, do: raise("Meilisearch task request failed.")

    case request(opts, "/tasks/#{id}", []) do
      %{"status" => "succeeded"} ->
        :ok

      %{"status" => "failed", "error" => %{"code" => "index_already_exists"}} when existing ->
        :ok

      %{"status" => state} when state in ["enqueued", "processing"] ->
        Process.sleep(50)
        wait(opts, id, until, existing)

      _ ->
        raise "Meilisearch did not complete its task."
    end
  end
end

defmodule Molecule.Search.Typesense do
  @behaviour Molecule.Search
  import Molecule.Search.Common

  @types %{
    "text" => "string*",
    "keyword" => "string",
    "number" => "float",
    "boolean" => "bool",
    "date" => "int64",
    "geo" => "geopoint"
  }
  def new(opts \\ []) do
    key = opts[:api_key] || System.get_env("TYPESENSE_API_KEY", "")
    host = opts[:host] || System.get_env("TYPESENSE_HOST", "localhost")
    port = opts[:port] || System.get_env("TYPESENSE_PORT", "8108")
    scheme = opts[:protocol] || System.get_env("TYPESENSE_PROTOCOL", "http")

    nodes =
      for node <- opts[:nodes] || [%{protocol: scheme, host: host, port: port}] do
        unless node.protocol in ["http", "https"] and
                 Regex.match?(~r/^[a-zA-Z0-9._-]+\z/, node.host) and
                 Regex.match?(~r/^[0-9]+\z/, to_string(node.port)),
               do: raise(ArgumentError, "Invalid Typesense node")

        "#{node.protocol}://#{node.host}:#{node.port}"
      end

    if nodes == [], do: raise(ArgumentError, "At least one Typesense node is required")

    {__MODULE__,
     [
       nodes: nodes,
       retries: Keyword.get(opts, :num_retries, 3),
       timeout: trunc(Keyword.get(opts, :connection_timeout_seconds, 5) * 1000),
       headers: [{"x-typesense-api-key", key}]
     ]}
  end

  defp base(name), do: "/collections/" <> segment(name)
  @impl true
  def create_index(opts, name, input) do
    schema = stringify(input)

    fields =
      if schema["fields"] do
        for {field, type} <- schema["fields"] do
          f = %{
            name: field,
            type: Map.get(@types, type, "string"),
            facet: field in (schema["filterableFields"] || []),
            sort: field in (schema["sortableFields"] || [])
          }

          if type == "text", do: Map.put(f, :optional, true), else: f
        end
      else
        [%{name: ".*", type: "auto"}]
      end

    request(
      opts,
      "/collections",
      [method: :post, json: %{name: segment(name), fields: fields, enable_nested_fields: true}],
      [409]
    )

    :ok
  end

  @impl true
  def delete_index(opts, name) do
    request(opts, base(name), method: :delete)
    :ok
  end

  @impl true
  def index(opts, name, id, document) do
    request(opts, base(name) <> "/documents",
      method: :post,
      params: [action: "upsert"],
      json: Map.put_new(stringify(document), "id", id)
    )

    :ok
  end

  @impl true
  def bulk_index(_, _, []), do: %{indexed: 0, failed: 0, errors: %{}}

  def bulk_index(opts, name, values) do
    body = Enum.map_join(docs(values), "\n", &Jason.encode!/1)

    response =
      request(opts, base(name) <> "/documents/import?action=upsert", method: :post, body: body)

    rows =
      case response do
        data when is_binary(data) ->
          String.split(data, "\n", trim: true) |> Enum.map(&Jason.decode!/1)

        list when is_list(list) ->
          list

        row ->
          [row]
      end

    if length(rows) != length(values),
      do: raise("Typesense returned an incomplete import response.")

    failed =
      for {row, doc} <- Enum.zip(rows, stringify(values)),
          row["success"] != true,
          do: {doc["id"], "Typesense rejected the document."}

    %{indexed: length(values) - length(failed), failed: length(failed), errors: Map.new(failed)}
  end

  @impl true
  def delete(opts, name, id) do
    request(opts, base(name) <> "/documents/" <> document_id(id), method: :delete)
    :ok
  end

  @impl true
  def get_document(opts, name, id) do
    if doc = request(opts, base(name) <> "/documents/" <> document_id(id), [], [404]),
      do: Map.delete(doc, "id")
  end

  @impl true
  def suggest(opts, name, text, input) do
    o = stringify(input)

    params = %{
      q: text,
      query_by: Enum.join(o["fields"] || ["*"], ","),
      per_page: o["limit"] || 10,
      prefix: true
    }

    params = if o["fuzzy"], do: Map.put(params, :num_typos, 2), else: params
    response = request(opts, base(name) <> "/documents/search", params: params)
    Enum.map(response["hits"], &suggestion(&1["document"], &1["text_match"], false))
  end

  @impl true
  def search(opts, name, input) do
    q = query(input)

    params =
      %{q: if(String.trim(q.text) == "", do: "*", else: q.text), query_by: "*"}
      |> put(:filter_by, Enum.join(filters(q, "Typesense"), " && "))
      |> put(:sort_by, Enum.join(q.sort, ","))
      |> put(:facet_by, Enum.join(q.facets, ","))

    m = q.marker

    params =
      if m,
        do:
          Map.merge(params, %{
            highlight_full_fields: "*",
            highlight_start_tag: m <> "[",
            highlight_end_tag: m <> "]"
          }),
        else: params

    path = base(name) <> "/documents/search"

    page =
      if q.per_page > 250,
        do: %{offset: q.offset, limit: 250},
        else: %{page: q.page, per_page: q.per_page}

    response = request(opts, path, params: Map.merge(params, page))
    total = response["found"] || 0

    rows =
      more(
        opts,
        path,
        params,
        response["hits"] || [],
        q.offset,
        min(total - q.offset, q.per_page)
      )

    hits =
      for row <- rows do
        doc = row["document"]
        fields = for h <- row["highlights"] || [], do: {h["field"], h["snippet"]}
        hit(Map.delete(doc, "id"), doc["id"], row["text_match"], m, fields)
      end

    facets =
      if response["facet_counts"] not in [nil, []] do
        Map.new(response["facet_counts"], fn f ->
          {f["field_name"], Enum.map(f["counts"], &Map.take(&1, ["value", "count"]))}
        end)
      end

    result(q, hits, total, facets)
  end

  defp more(opts, path, params, rows, offset, n) when length(rows) == 250 and n > 250 do
    next =
      request(opts, path,
        params: Map.merge(params, %{offset: offset + 250, limit: min(250, n - 250)})
      )

    rows ++ more(opts, path, params, next["hits"] || [], offset + 250, n - 250)
  end

  defp more(_, _, _, rows, _, _), do: rows
end
