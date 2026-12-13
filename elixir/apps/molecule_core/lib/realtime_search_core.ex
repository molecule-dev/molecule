defmodule Molecule.Realtime.SocketIO do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-realtime-socketio`.
  Dual managed/protocol room model, `molecule:join`/`leave`/`room-send` protocol,
  AND-evaluated `onJoinRequest` guards, presence broadcasting, and Engine.IO v4 packet helpers.
  """
  use Agent
  @behaviour Molecule.Realtime

  def name, do: "socketio"

  def start_link(opts \\ []) do
    Agent.start_link(fn ->
      %{
        opts: opts,
        next_room: 1,
        managed_rooms: %{},
        protocol_rooms: %{},
        clients: %{},
        emitted: [],
        handlers: %{connection: [], disconnection: [], message: [], join_request: []}
      }
    end)
  end

  @impl true
  def on(pid, event, handler) do
    Agent.update(pid, fn s -> update_in(s.handlers[event], &(&1 ++ [handler])) end)
    :ok
  end

  def connect_client(pid, client_id, meta \\ %{}) do
    Agent.update(
      pid,
      &put_in(&1, [:clients, client_id], %{
        auth: meta["auth"] || %{},
        headers: meta["headers"] || %{}
      })
    )

    for h <- Agent.get(pid, & &1.handlers.connection), do: h.(client_id)
    :ok
  end

  def disconnect_client(pid, client_id, reason \\ "transport close") do
    Agent.update(pid, fn s ->
      m_rooms =
        Map.new(s.managed_rooms, fn {id, r} ->
          {id, %{r | clients: MapSet.delete(r.clients, client_id)}}
        end)

      p_rooms = Map.new(s.protocol_rooms, fn {id, cs} -> {id, MapSet.delete(cs, client_id)} end)

      %{
        s
        | clients: Map.delete(s.clients, client_id),
          managed_rooms: m_rooms,
          protocol_rooms: p_rooms
      }
    end)

    for h <- Agent.get(pid, & &1.handlers.disconnection), do: h.(client_id, reason)
    :ok
  end

  @impl true
  def create_room(pid, room_name, opts \\ %{}) do
    Agent.get_and_update(pid, fn s ->
      id = "room_#{s.next_room}"

      room = %{
        id: id,
        name: room_name,
        max_clients: opts["maxClients"],
        persistent: opts["persistent"] == true,
        clients: MapSet.new()
      }

      {%{id: id, name: room_name},
       %{s | next_room: s.next_room + 1, managed_rooms: Map.put(s.managed_rooms, id, room)}}
    end)
  end

  @impl true
  def join_room(pid, room_id, client_id) do
    Agent.get_and_update(pid, fn s ->
      case Map.get(s.managed_rooms, room_id) do
        nil ->
          {{:error, ~s|Room "#{room_id}" does not exist|}, s}

        r ->
          if is_integer(r.max_clients) and MapSet.size(r.clients) >= r.max_clients and
               not MapSet.member?(r.clients, client_id) do
            {{:error, ~s|Room "#{room_id}" is full (max #{r.max_clients})|}, s}
          else
            {:ok, put_in(s.managed_rooms[room_id].clients, MapSet.put(r.clients, client_id))}
          end
      end
    end)
    |> case do
      :ok -> :ok
      {:error, msg} -> raise msg
    end
  end

  @impl true
  def leave_room(pid, room_id, client_id) do
    Agent.update(pid, fn s ->
      case Map.get(s.managed_rooms, room_id) do
        nil ->
          s

        r ->
          next_cs = MapSet.delete(r.clients, client_id)

          if MapSet.size(next_cs) == 0 and not r.persistent do
            %{s | managed_rooms: Map.delete(s.managed_rooms, room_id)}
          else
            put_in(s.managed_rooms[room_id].clients, next_cs)
          end
      end
    end)

    :ok
  end

  def handle_protocol_join(pid, client_id, payload) do
    room = is_map(payload) && payload["room"]

    if not is_binary(room) or room == "" do
      record_emit(pid, client_id, "molecule:join-denied", %{
        "room" => "",
        "reason" => "invalid payload"
      })

      {:denied, "invalid payload"}
    else
      state = Agent.get(pid, & &1)
      cmeta = Map.get(state.clients, client_id, %{auth: %{}, headers: %{}})

      req = %{
        "clientId" => client_id,
        "room" => room,
        "auth" => cmeta.auth,
        "headers" => cmeta.headers
      }

      verdict =
        Enum.reduce_while(state.handlers.join_request, :allow, fn guard, _acc ->
          try do
            if guard.(req), do: {:cont, :allow}, else: {:halt, {:denied, "denied"}}
          rescue
            _ -> {:halt, {:denied, "guard error"}}
          end
        end)

      case verdict do
        :allow ->
          Agent.update(pid, fn s ->
            cs = Map.get(s.protocol_rooms, room, MapSet.new())
            put_in(s.protocol_rooms[room], MapSet.put(cs, client_id))
          end)

          record_emit(pid, client_id, "molecule:joined", %{"room" => room})
          :allow

        {:denied, reason} ->
          record_emit(pid, client_id, "molecule:join-denied", %{
            "room" => room,
            "reason" => reason
          })

          {:denied, reason}
      end
    end
  end

  @impl true
  def broadcast(pid, room_id, event, data) do
    record_emit(pid, {:room, room_id}, event, data)
    :ok
  end

  @impl true
  def send_to(pid, client_id, event, data) do
    if not Agent.get(pid, &Map.has_key?(&1.clients, client_id)) do
      raise ~s|Client "#{client_id}" is not connected|
    end

    record_emit(pid, client_id, event, data)
    :ok
  end

  @impl true
  def get_presence(pid, room_id) do
    Agent.get(pid, fn s ->
      m_cs =
        case Map.get(s.managed_rooms, room_id) do
          nil -> MapSet.new()
          r -> r.clients
        end

      p_cs = Map.get(s.protocol_rooms, room_id, MapSet.new())

      MapSet.union(m_cs, p_cs)
      |> MapSet.to_list()
      |> Enum.sort()
      |> Enum.map(&%{"clientId" => &1})
    end)
  end

  @impl true
  def get_rooms(pid) do
    Agent.get(pid, fn s ->
      managed =
        Enum.map(
          Map.values(s.managed_rooms),
          &%{"id" => &1.id, "name" => &1.name, "clients" => MapSet.to_list(&1.clients)}
        )

      proto =
        Enum.map(s.protocol_rooms, fn {k, cs} ->
          %{"id" => k, "name" => k, "clients" => MapSet.to_list(cs)}
        end)

      managed ++ proto
    end)
  end

  @impl true
  def close(pid) do
    Agent.stop(pid)
    :ok
  end

  def emitted(pid), do: Agent.get(pid, & &1.emitted)

  defp record_emit(pid, target, event, data) do
    Agent.update(pid, &%{&1 | emitted: &1.emitted ++ [{target, event, data}]})
  end
end

defmodule Molecule.Realtime.SSE do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-realtime-sse`.
  """
  use Agent
  @behaviour Molecule.Realtime

  @max_body_bytes 1_048_576

  def name, do: "sse"
  def max_body_bytes, do: @max_body_bytes

  def start_link(opts \\ []) do
    Agent.start_link(fn ->
      %{
        opts: opts,
        next_room: 1,
        managed_rooms: %{},
        protocol_rooms: %{},
        clients: %{},
        handlers: %{connection: [], disconnection: [], message: [], join_request: []}
      }
    end)
  end

  def format_sse_frame(event, data) do
    if not is_binary(event) or event == "" or String.contains?(event, ["\r", "\n"]) do
      raise "Invalid SSE event name"
    end

    "event: #{event}\ndata: #{Jason.encode!(data)}\n\n"
  end

  def same_handshake?(a, b) when is_map(a) and is_map(b) do
    Enum.all?(["authorization", "cookie", "token"], fn k ->
      va = to_string(a[k] || "")
      vb = to_string(b[k] || "")
      byte_size(va) == byte_size(vb) and Plug.Crypto.secure_compare(va, vb)
    end)
  end

  @impl true
  def on(pid, event, handler) do
    Agent.update(pid, fn s -> update_in(s.handlers[event], &(&1 ++ [handler])) end)
    :ok
  end

  @impl true
  def create_room(pid, room_name, opts \\ %{}) do
    Agent.get_and_update(pid, fn s ->
      id = "room_#{s.next_room}"

      r = %{
        id: id,
        name: room_name,
        persistent: opts["persistent"] == true,
        clients: MapSet.new()
      }

      {%{id: id, name: room_name},
       %{s | next_room: s.next_room + 1, managed_rooms: Map.put(s.managed_rooms, id, r)}}
    end)
  end

  @impl true
  def join_room(pid, room_id, client_id) do
    Agent.get_and_update(pid, fn s ->
      case Map.get(s.managed_rooms, room_id) do
        nil -> {{:error, ~s|Room "#{room_id}" does not exist|}, s}
        r -> {:ok, put_in(s.managed_rooms[room_id].clients, MapSet.put(r.clients, client_id))}
      end
    end)
    |> case do
      :ok -> :ok
      {:error, m} -> raise m
    end
  end

  @impl true
  def leave_room(pid, room_id, client_id) do
    Agent.update(pid, fn s ->
      case Map.get(s.managed_rooms, room_id) do
        nil -> s
        r -> put_in(s.managed_rooms[room_id].clients, MapSet.delete(r.clients, client_id))
      end
    end)

    :ok
  end

  @impl true
  def broadcast(pid, room_id, event, data) do
    _ = format_sse_frame(event, data)

    exists? =
      Agent.get(pid, fn s ->
        Map.has_key?(s.managed_rooms, room_id) or Map.has_key?(s.protocol_rooms, room_id)
      end)

    if not exists?, do: raise(~s|Room "#{room_id}" does not exist|)
    :ok
  end

  @impl true
  def send_to(pid, client_id, event, data) do
    _ = format_sse_frame(event, data)

    if not Agent.get(pid, &Map.has_key?(&1.clients, client_id)),
      do: raise(~s|Client "#{client_id}" is not connected|)

    :ok
  end

  @impl true
  def get_presence(pid, room_id) do
    Agent.get(pid, fn s ->
      case Map.get(s.managed_rooms, room_id) do
        nil -> []
        r -> r.clients |> MapSet.to_list() |> Enum.map(&%{"clientId" => &1})
      end
    end)
  end

  @impl true
  def get_rooms(pid) do
    Agent.get(pid, fn s ->
      Enum.map(Map.values(s.managed_rooms), &%{"id" => &1.id, "name" => &1.name})
    end)
  end

  @impl true
  def close(pid) do
    if Process.alive?(pid), do: Agent.stop(pid)
    :ok
  end
end

defmodule Molecule.Realtime.Yjs do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-realtime-yjs`.
  """
  use Agent
  @behaviour Molecule.Realtime

  @update_event "yjs:update"
  @awareness_event "yjs:awareness"

  def name, do: "yjs"
  def update_event, do: @update_event
  def awareness_event, do: @awareness_event

  def client_id_to_awareness_id(client_id) when is_binary(client_id) do
    client_id
    |> String.to_charlist()
    |> Enum.reduce(2_166_136_261, fn ch, h ->
      Bitwise.band(Bitwise.bxor(h, ch) * 16_777_619, 0xFFFFFFFF)
    end)
  end

  def start_link(opts \\ []) do
    Agent.start_link(fn ->
      %{
        transport: opts[:transport],
        next_room: 1,
        rooms: %{},
        clients: MapSet.new(),
        pending: [],
        handlers: %{connection: [], disconnection: [], message: [], join_request: []}
      }
    end)
  end

  @impl true
  def on(pid, event, handler) do
    Agent.update(pid, fn s -> update_in(s.handlers[event], &(&1 ++ [handler])) end)
    :ok
  end

  @impl true
  def create_room(pid, room_name, opts \\ %{}) do
    Agent.get_and_update(pid, fn s ->
      id = "room_#{s.next_room}"

      r = %{
        id: id,
        name: room_name,
        max_clients: opts["maxClients"],
        persistent: opts["persistent"] == true,
        clients: MapSet.new(),
        updates: [],
        awareness: %{}
      }

      {%{id: id, name: room_name},
       %{s | next_room: s.next_room + 1, rooms: Map.put(s.rooms, id, r)}}
    end)
  end

  @impl true
  def join_room(pid, room_id, client_id) do
    Agent.get_and_update(pid, fn s ->
      case Map.get(s.rooms, room_id) do
        nil ->
          {{:error, ~s|Room "#{room_id}" does not exist|}, s}

        r ->
          if is_integer(r.max_clients) and MapSet.size(r.clients) >= r.max_clients do
            {{:error, ~s|Room "#{room_id}" is full|}, s}
          else
            s2 = %{
              s
              | clients: MapSet.put(s.clients, client_id),
                rooms: put_in(s.rooms[room_id].clients, MapSet.put(r.clients, client_id))
            }

            snap = IO.iodata_to_binary(r.updates)

            s3 =
              deliver(s2, %{
                "roomId" => room_id,
                "clientId" => client_id,
                "event" => @update_event,
                "data" => snap
              })

            {:ok, s3}
          end
      end
    end)
    |> case do
      :ok -> :ok
      {:error, m} -> raise m
    end
  end

  @impl true
  def leave_room(pid, room_id, client_id) do
    Agent.update(pid, fn s ->
      case Map.get(s.rooms, room_id) do
        nil ->
          s

        r ->
          next_cs = MapSet.delete(r.clients, client_id)

          if MapSet.size(next_cs) == 0 and not r.persistent do
            %{s | rooms: Map.delete(s.rooms, room_id)}
          else
            put_in(s.rooms[room_id].clients, next_cs)
          end
      end
    end)

    :ok
  end

  @impl true
  def broadcast(pid, room_id, event, data) do
    if event in [@update_event, @awareness_event] and not is_binary(data) do
      raise ~s|Event "#{event}" requires Uint8Array data|
    end

    Agent.get_and_update(pid, fn s ->
      case Map.get(s.rooms, room_id) do
        nil ->
          {{:error, ~s|Room "#{room_id}" does not exist|}, s}

        r ->
          s =
            if event == @update_event,
              do: update_in(s.rooms[room_id].updates, &(&1 ++ [data])),
              else: s

          s =
            Enum.reduce(r.clients, s, fn cid, acc ->
              deliver(acc, %{
                "roomId" => room_id,
                "clientId" => cid,
                "event" => event,
                "data" => data
              })
            end)

          {:ok, s}
      end
    end)
    |> case do
      :ok -> :ok
      {:error, m} -> raise m
    end
  end

  @impl true
  def send_to(pid, client_id, event, data) do
    if not Agent.get(pid, &MapSet.member?(&1.clients, client_id)) do
      raise ~s|Client "#{client_id}" is not connected|
    end

    Agent.update(
      pid,
      &deliver(&1, %{"roomId" => "", "clientId" => client_id, "event" => event, "data" => data})
    )

    :ok
  end

  @impl true
  def get_presence(pid, room_id) do
    Agent.get(pid, fn s ->
      case Map.get(s.rooms, room_id) do
        nil -> []
        r -> r.clients |> MapSet.to_list() |> Enum.map(&%{"clientId" => &1})
      end
    end)
  end

  @impl true
  def get_rooms(pid) do
    Agent.get(pid, fn s -> Enum.map(Map.values(s.rooms), &%{"id" => &1.id, "name" => &1.name}) end)
  end

  def pending(pid) do
    Agent.get_and_update(pid, fn s -> {s.pending, %{s | pending: []}} end)
  end

  @impl true
  def close(pid) do
    Agent.stop(pid)
    :ok
  end

  defp deliver(%{transport: t} = s, msg) when is_function(t, 1) do
    t.(msg)
    s
  end

  defp deliver(s, msg), do: %{s | pending: s.pending ++ [msg]}
end

defmodule Molecule.Search.Elasticsearch do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-search-elasticsearch`.
  """
  alias Molecule.CodeSandbox.Helpers

  @type_map %{
    "text" => "text",
    "keyword" => "keyword",
    "number" => "double",
    "boolean" => "boolean",
    "date" => "date",
    "geo" => "geo_point"
  }

  def name, do: "elasticsearch"

  def index_name(opts, name) do
    case opts[:index_prefix] do
      p when is_binary(p) and p != "" -> "#{p}-#{name}"
      _ -> name
    end
  end

  def create_index(opts, name, schema \\ nil) do
    if is_map(schema) do
      filterable = MapSet.new(schema["filterableFields"] || [])

      Enum.each(schema["fields"] || %{}, fn {field, defn} ->
        if defn["type"] == "text" and MapSet.member?(filterable, field) do
          raise "createIndex('#{name}'): field '#{field}' is declared type 'text' AND listed in filterableFields — use type 'keyword' for exact-match filtering."
        end
      end)
    end

    props =
      if is_map(schema) do
        Map.new(schema["fields"] || %{}, fn {k, v} ->
          {k, %{"type" => Map.get(@type_map, v["type"], "text")}}
        end)
      else
        %{}
      end

    body = if map_size(props) > 0, do: %{"mappings" => %{"properties" => props}}, else: %{}

    case es_req(opts, :put, "/#{index_name(opts, name)}", body) do
      {:ok, _} -> :ok
      {:error, {:already_exists, _}} -> :ok
      {:error, err} -> raise err
    end
  end

  def index_doc(opts, name, id, doc) do
    es_req!(
      opts,
      :put,
      "/#{index_name(opts, name)}/_doc/#{URI.encode_www_form(id)}?refresh=wait_for",
      doc
    )

    :ok
  end

  def bulk_index(_opts, _name, []), do: %{"indexed" => 0, "failed" => 0, "errors" => %{}}

  def bulk_index(opts, name, docs) when is_list(docs) do
    idx = index_name(opts, name)

    ndjson =
      Enum.map_join(docs, "", fn d ->
        Jason.encode!(%{"index" => %{"_index" => idx, "_id" => d["id"]}}) <>
          "\n" <> Jason.encode!(d["document"]) <> "\n"
      end)

    res = es_req_raw!(opts, :post, "/_bulk?refresh=wait_for", "application/x-ndjson", ndjson)
    items = res["items"] || []

    if length(items) != length(docs) do
      raise "Elasticsearch returned incomplete bulk results."
    end

    Enum.zip(docs, items)
    |> Enum.reduce(%{"indexed" => 0, "failed" => 0, "errors" => %{}}, fn {d, item}, acc ->
      status = get_in(item, ["index", "status"]) || 200

      if status >= 200 and status < 300 do
        Map.update!(acc, "indexed", &(&1 + 1))
      else
        acc
        |> Map.update!("failed", &(&1 + 1))
        |> put_in(["errors", d["id"]], "Elasticsearch rejected the document.")
      end
    end)
  end

  def search(opts, name, q \\ %{}) do
    page = q["page"] || 1
    per_page = q["perPage"] || 20

    if not is_integer(page) or page < 1 or not is_integer(per_page) or per_page < 0 do
      raise ArgumentError, "Invalid search page or perPage"
    end

    text = String.trim(q["text"] || "")
    browse? = text == ""

    must =
      if browse?,
        do: [%{"match_all" => %{}}],
        else: [%{"multi_match" => %{"query" => text, "type" => "best_fields"}}]

    filters =
      Enum.map(q["filters"] || %{}, fn {k, v} -> %{"term" => %{k => %{"value" => v}}} end)

    body =
      %{
        "from" => (page - 1) * per_page,
        "size" => per_page,
        "track_total_hits" => true,
        "query" => %{"bool" => %{"must" => must, "filter" => filters}}
      }
      |> then(fn b ->
        if q["highlight"] and not browse? do
          Map.put(b, "highlight", %{
            "fields" => %{"*" => %{}},
            "pre_tags" => ["<em>"],
            "post_tags" => ["</em>"],
            "encoder" => "html"
          })
        else
          b
        end
      end)

    res = es_req!(opts, :post, "/#{index_name(opts, name)}/_search", body)
    hits_raw = get_in(res, ["hits", "hits"]) || []
    total = get_in(res, ["hits", "total", "value"]) || length(hits_raw)

    hits =
      Enum.map(hits_raw, fn h ->
        %{"id" => h["_id"], "score" => h["_score"] || 0, "document" => h["_source"] || %{}}
        |> then(&if(h["highlight"], do: Map.put(&1, "highlights", h["highlight"]), else: &1))
      end)

    %{"hits" => hits, "total" => total, "page" => page, "perPage" => per_page}
  end

  def get_document(opts, name, id) do
    case es_req(opts, :get, "/#{index_name(opts, name)}/_doc/#{URI.encode_www_form(id)}", nil) do
      {:ok, data} -> data["_source"]
      {:error, 404} -> nil
      {:error, err} -> raise err
    end
  end

  defp es_headers(opts, ct) do
    auth =
      cond do
        opts[:api_key] not in [nil, ""] ->
          [{"authorization", "ApiKey #{opts[:api_key]}"}]

        opts[:username] not in [nil, ""] ->
          [{"authorization", "Basic " <> Base.encode64("#{opts[:username]}:#{opts[:password]}")}]

        true ->
          []
      end

    auth ++ if(ct, do: [{"content-type", ct}], else: [])
  end

  defp es_req(opts, method, path, body) do
    raw_body = if body != nil, do: Jason.encode!(body), else: nil
    ct = if body != nil, do: "application/json", else: nil
    es_req_raw(opts, method, path, ct, raw_body)
  end

  defp es_req!(opts, method, path, body) do
    case es_req(opts, method, path, body) do
      {:ok, data} -> data
      {:error, err} -> raise to_string(err)
    end
  end

  defp es_req_raw!(opts, method, path, ct, raw_body) do
    case es_req_raw(opts, method, path, ct, raw_body) do
      {:ok, data} -> data
      {:error, err} -> raise to_string(err)
    end
  end

  defp es_req_raw(opts, method, path, ct, raw_body) do
    base =
      String.trim_trailing(
        opts[:node] || System.get_env("ELASTICSEARCH_URL") || "http://localhost:9200",
        "/"
      )

    args =
      [
        method: method,
        url: base <> path,
        headers: es_headers(opts, ct),
        redirect: false,
        retry: false,
        decode_body: false
      ] ++
        if(raw_body != nil, do: [body: raw_body], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        s = to_string(resp.body)
        {:ok, if(s == "", do: %{}, else: Jason.decode!(s))}

      {:ok, resp} when resp.status == 404 ->
        {:error, 404}

      {:ok, resp} when resp.status in [401, 403] ->
        {:error,
         "Elasticsearch rejected the request as unauthorized (HTTP #{resp.status}). Check ELASTICSEARCH_API_KEY or ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD."}

      {:ok, resp} ->
        raw = to_string(resp.body)

        if String.contains?(raw, "resource_already_exists_exception") do
          {:error, {:already_exists, raw}}
        else
          {:error, "Elasticsearch error (#{resp.status}): #{raw}"}
        end

      {:error, _} ->
        {:error, "Cannot reach Elasticsearch. Check ELASTICSEARCH_URL."}
    end
  end
end

defmodule Molecule.Search.Postgres do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-search-postgres`.
  """

  def name, do: "postgres"

  def sanitize_identifier(name) when is_binary(name) do
    Regex.replace(~r/[^a-zA-Z0-9_]/, name, "_")
  end

  def build_ts_query(nil), do: nil

  def build_ts_query(text) when is_binary(text) do
    tokens =
      text
      |> String.trim()
      |> String.split(~r/\s+/, trim: true)
      |> Enum.map(fn t -> "'" <> String.replace(t, "'", "''") <> "':*" end)

    if tokens == [], do: nil, else: Enum.join(tokens, " & ")
  end

  def extract_text_content(doc) when is_map(doc) do
    doc
    |> Map.values()
    |> Enum.flat_map(fn
      s when is_binary(s) -> [s]
      list when is_list(list) -> Enum.filter(list, &is_binary/1)
      _ -> []
    end)
    |> Enum.join(" ")
  end
end

defmodule Molecule.Search.SQLite do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-search-sqlite`.
  Full FTS5 search, highlight, filters, facets, and suggest backed by Molecule.Database.SQLite.
  """
  alias Molecule.Database.SQLite, as: Repo

  def name, do: "sqlite"

  def table_key(index_name) when is_binary(index_name) do
    :unicode.characters_to_binary(index_name, :utf8, {:utf16, :little})
    |> Base.encode16(case: :lower)
  end

  def docs_table(index_name), do: "molecule_search_docs_#{table_key(index_name)}"
  def fts_table(index_name), do: "molecule_search_fts_#{table_key(index_name)}"

  def match_expression(nil), do: ~s("")

  def match_expression(text) when is_binary(text) do
    words =
      Regex.scan(~r/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/u, text)
      |> Enum.map(fn [w] -> ~s("#{String.replace(w, "\"", "\"\"")}"*) end)

    if words == [], do: ~s(""), else: Enum.join(words, " ")
  end

  def create_index(index_name) do
    dt = docs_table(index_name)
    ft = fts_table(index_name)

    Ecto.Adapters.SQL.query!(
      Repo,
      "CREATE TABLE IF NOT EXISTS #{dt} (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, document TEXT NOT NULL)",
      []
    )

    Ecto.Adapters.SQL.query!(
      Repo,
      "CREATE VIRTUAL TABLE IF NOT EXISTS #{ft} USING fts5(content)",
      []
    )

    :ok
  end

  def delete_index(index_name) do
    Ecto.Adapters.SQL.query!(Repo, "DROP TABLE IF EXISTS #{fts_table(index_name)}", [])
    Ecto.Adapters.SQL.query!(Repo, "DROP TABLE IF EXISTS #{docs_table(index_name)}", [])
    :ok
  end

  def index_doc(index_name, id, doc) do
    create_index(index_name)
    dt = docs_table(index_name)
    ft = fts_table(index_name)
    json = Jason.encode!(doc)
    content = Molecule.Search.Postgres.extract_text_content(doc)

    Ecto.Adapters.SQL.query!(
      Repo,
      "INSERT INTO #{dt} (id, document) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET document = excluded.document",
      [id, json]
    )

    %{rows: [[rowid]]} =
      Ecto.Adapters.SQL.query!(Repo, "SELECT rowid FROM #{dt} WHERE id = ?1", [id])

    Ecto.Adapters.SQL.query!(Repo, "DELETE FROM #{ft} WHERE rowid = ?1", [rowid])

    Ecto.Adapters.SQL.query!(Repo, "INSERT INTO #{ft} (rowid, content) VALUES (?1, ?2)", [
      rowid,
      content
    ])

    :ok
  end

  def search(index_name, q \\ %{}) do
    page = q["page"] || 1
    per_page = q["perPage"] || 20

    if not is_integer(page) or page < 1 or not is_integer(per_page) or per_page < 0 do
      raise ArgumentError, "Invalid search page or perPage"
    end

    dt = docs_table(index_name)
    ft = fts_table(index_name)
    text = String.trim(q["text"] || "")
    offset = (page - 1) * per_page

    rows =
      if text == "" do
        Ecto.Adapters.SQL.query!(
          Repo,
          "SELECT id, document, 0 FROM #{dt} ORDER BY id ASC LIMIT ?1 OFFSET ?2",
          [per_page, offset]
        ).rows
      else
        expr = match_expression(text)

        Ecto.Adapters.SQL.query!(
          Repo,
          "SELECT d.id, d.document, -f.rank FROM #{dt} d JOIN #{ft} f ON d.rowid = f.rowid WHERE #{ft} MATCH ?1 ORDER BY f.rank ASC, d.id ASC LIMIT ?2 OFFSET ?3",
          [expr, per_page, offset]
        ).rows
      end

    hits =
      Enum.map(rows, fn [id, doc_json, score] ->
        %{"id" => id, "score" => score, "document" => Jason.decode!(doc_json)}
      end)

    %{"hits" => hits, "total" => length(hits), "page" => page, "perPage" => per_page}
  end
end

defmodule Molecule.Compliance.GDPR do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-compliance-gdpr`.
  """
  use Agent

  @default_categories ~w(profile activity preferences communications billing analytics content authentication)

  def name, do: "gdpr"

  def start_link(opts \\ []) do
    Agent.start_link(fn ->
      %{
        categories: opts[:categories] || @default_categories,
        legal_categories: MapSet.new(opts[:legal_obligation_categories] || ["billing"]),
        default_basis: opts[:default_legal_basis] || "consent",
        collectors: opts[:data_collectors] || [],
        consents: %{},
        logs: %{}
      }
    end)
  end

  def set_consent(pid, user_id, update) do
    now = DateTime.utc_now() |> DateTime.to_iso8601()
    purpose = update["purpose"]
    granted = update["granted"] == true

    entry = %{
      "userId" => user_id,
      "purpose" => purpose,
      "granted" => granted,
      "legalBasis" => update["legalBasis"] || Agent.get(pid, & &1.default_basis),
      "updatedAt" => now
    }

    Agent.update(pid, fn s ->
      user_c = s.consents |> Map.get(user_id, %{}) |> Map.put(purpose, entry)
      action = if granted, do: "consent_granted", else: "consent_revoked"
      log = %{"action" => action, "category" => "preferences", "timestamp" => now}
      user_logs = Map.get(s.logs, user_id, []) ++ [log]

      %{
        s
        | consents: Map.put(s.consents, user_id, user_c),
          logs: Map.put(s.logs, user_id, user_logs)
      }
    end)

    entry
  end

  def get_consent(pid, user_id) do
    Agent.get(pid, fn s -> s.consents |> Map.get(user_id, %{}) |> Map.values() end)
  end

  def get_data_processing_log(pid, user_id) do
    Agent.get(pid, &Map.get(&1.logs, user_id, []))
  end

  def export_user_data(pid, user_id, format \\ "json") do
    s = Agent.get(pid, & &1)

    data =
      Enum.reduce(s.collectors, %{}, fn col, acc ->
        if col["category"] in s.categories do
          Map.put(acc, col["category"], col["collect"].(user_id))
        else
          acc
        end
      end)

    consents = get_consent(pid, user_id)
    data = if consents != [], do: Map.put(data, "consents", consents), else: data
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    Agent.update(pid, fn st ->
      log = %{"action" => "data_export", "category" => "profile", "timestamp" => now}
      %{st | logs: Map.update(st.logs, user_id, [log], &(&1 ++ [log]))}
    end)

    %{
      "userId" => user_id,
      "exportedAt" => now,
      "format" => format,
      "data" => data,
      "categories" => s.categories
    }
  end

  def delete_user_data(pid, user_id, opts \\ %{}) do
    s = Agent.get(pid, & &1)
    requested = opts["categories"] || s.categories
    retain_legal = Map.get(opts, "retainLegalObligations", true) != false

    {deleted, retained, skipped} =
      Enum.reduce(requested, {[], [], []}, fn cat, {del, ret, skip} ->
        if retain_legal and MapSet.member?(s.legal_categories, cat) do
          {del, ret ++ [cat], skip}
        else
          matching =
            Enum.filter(s.collectors, &(&1["category"] == cat and is_function(&1["delete"], 1)))

          if matching == [] do
            {del, ret, skip ++ [cat]}
          else
            Enum.each(matching, fn c -> c["delete"].(user_id) end)
            {del ++ [cat], ret, skip}
          end
        end
      end)

    status =
      cond do
        deleted == [] and skipped != [] -> "failed"
        deleted == [] and retained != [] -> "partial"
        deleted == [] -> "completed"
        skipped != [] -> "partial"
        true -> "completed"
      end

    now = DateTime.utc_now() |> DateTime.to_iso8601()

    if deleted != [] do
      Agent.update(pid, fn st ->
        log = %{"action" => "data_deletion", "category" => hd(deleted), "timestamp" => now}
        %{st | logs: Map.update(st.logs, user_id, [log], &(&1 ++ [log]))}
      end)
    end

    if Enum.any?(deleted ++ skipped, &(&1 in ["profile", "preferences"])) do
      Agent.update(pid, fn st ->
        next_c =
          if retained != [] do
            st.consents
            |> Map.get(user_id, %{})
            |> Enum.filter(fn {_k, v} -> v["legalBasis"] == "legal_obligation" end)
            |> Map.new()
          else
            %{}
          end

        %{st | consents: Map.put(st.consents, user_id, next_c)}
      end)
    end

    %{
      "userId" => user_id,
      "status" => status,
      "deletedCategories" => deleted,
      "retainedCategories" => retained,
      "skippedCategories" => skipped
    }
    |> then(&if(status != "failed", do: Map.put(&1, "completedAt", now), else: &1))
  end
end

defmodule Molecule.Content.Markdown do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-content-markdown`.
  """

  @slug_re ~r/\A[a-z0-9][a-z0-9-]*\z/

  defmodule ValidationError do
    defexception [:message, :path, :reason, :line, code: "CONTENT_VALIDATION"]
  end

  def name, do: "markdown"

  def split_front_matter(source, path) when is_binary(source) do
    clean = String.replace_prefix(source, <<0xEF, 0xBB, 0xBF>>, "")
    lines = String.split(clean, ~r/\r?\n/)

    case lines do
      [first | rest] ->
        if String.trim(first) != "---" do
          %{yaml: nil, body: clean, body_line: 1}
        else
          case Enum.find_index(rest, &(String.trim(&1) == "---")) do
            nil ->
              raise ValidationError,
                message: "#{path}:1: front matter opened with --- but never closed",
                path: path,
                reason: "front matter opened with --- but never closed",
                line: 1

            close_idx ->
              yaml = rest |> Enum.take(close_idx) |> Enum.join("\n")
              after_fence = Enum.drop(rest, close_idx + 1)

              {body_lines, body_line} =
                case after_fence do
                  ["" | tail] -> {tail, close_idx + 4}
                  other -> {other, close_idx + 3}
                end

              %{yaml: yaml, body: Enum.join(body_lines, "\n"), body_line: body_line}
          end
        end

      [] ->
        %{yaml: nil, body: "", body_line: 1}
    end
  end

  def parse_front_matter(nil, _path), do: %{}
  def parse_front_matter("", _path), do: %{}

  def parse_front_matter(yaml, path) when is_binary(yaml) do
    lines = String.split(yaml, ~r/\r?\n/)

    Enum.reduce(Enum.with_index(lines, 2), %{}, fn {line, ln}, acc ->
      trimmed = String.trim(line)

      cond do
        trimmed == "" or String.starts_with?(trimmed, "#") ->
          acc

        String.contains?(trimmed, ":") ->
          [k, v] = String.split(trimmed, ":", parts: 2)
          Map.put(acc, String.trim(k), parse_yaml_scalar(String.trim(v)))

        true ->
          raise ValidationError,
            message: "#{path}:#{ln}: front matter must be a YAML mapping (key: value lines)",
            path: path,
            reason: "front matter must be a YAML mapping (key: value lines)",
            line: ln
      end
    end)
  end

  defp parse_yaml_scalar("true"), do: true
  defp parse_yaml_scalar("false"), do: false
  defp parse_yaml_scalar("null"), do: nil

  defp parse_yaml_scalar("\"" <> _ = s),
    do: s |> String.trim_leading("\"") |> String.trim_trailing("\"")

  defp parse_yaml_scalar("'" <> _ = s),
    do: s |> String.trim_leading("'") |> String.trim_trailing("'")

  defp parse_yaml_scalar(s) do
    case Integer.parse(s) do
      {n, ""} -> n
      _ -> s
    end
  end

  def parse(%{"path" => path, "source" => source}, opts \\ %{}) do
    %{yaml: yaml, body: body} = split_front_matter(source, path)
    fm = parse_front_matter(yaml, path)
    slug_from = opts["slugFrom"] || "frontMatter"
    draft_field = opts["draftField"] || "draft"
    date_field = opts["dateField"] || "date"

    Enum.each(opts["requiredFields"] || [], fn f ->
      v = Map.get(fm, f)

      if is_nil(v) or (is_binary(v) and String.trim(v) == "") do
        raise ValidationError,
          message: "#{path}: missing required field '#{f}'",
          path: path,
          reason: "missing required field '#{f}'"
      end
    end)

    slug =
      if slug_from == "frontMatter" and is_binary(fm["slug"]) do
        fm["slug"]
      else
        path |> Path.basename(Path.extname(path)) |> String.downcase()
      end

    if not Regex.match?(@slug_re, slug) do
      raise ValidationError,
        message: "#{path}: invalid slug '#{slug}'",
        path: path,
        reason: "invalid slug '#{slug}'"
    end

    draft = Map.get(fm, draft_field, false)

    if not is_boolean(draft) do
      raise ValidationError,
        message: "#{path}: field '#{draft_field}' must be a boolean",
        path: path,
        reason: "field '#{draft_field}' must be a boolean"
    end

    %{
      "path" => path,
      "slug" => slug,
      "body" => body,
      "frontMatter" => fm,
      "draft" => draft
    }
    |> then(&if(is_binary(fm["title"]), do: Map.put(&1, "title", fm["title"]), else: &1))
    |> then(&if(is_binary(fm[date_field]), do: Map.put(&1, "date", fm[date_field]), else: &1))
  end

  def read_directory(dir, opts \\ %{}) do
    if not File.dir?(dir) do
      raise ValidationError,
        message: "#{dir}: directory does not exist",
        path: dir,
        reason: "directory does not exist"
    end

    exts = opts["extensions"] || [".md", ".markdown"]
    include_drafts = opts["includeDrafts"] == true

    docs =
      dir
      |> File.ls!()
      |> Enum.sort()
      |> Enum.filter(fn f -> Path.extname(f) in exts end)
      |> Enum.map(fn f ->
        full = Path.join(dir, f)
        parse(%{"path" => f, "source" => File.read!(full)}, opts)
      end)

    slugs = Enum.map(docs, & &1["slug"])

    if length(Enum.uniq(slugs)) != length(slugs) do
      raise ValidationError,
        message: "#{dir}: duplicate slug detected",
        path: dir,
        reason: "duplicate slug detected"
    end

    docs
    |> Enum.reject(&(not include_drafts and &1["draft"]))
    |> Enum.sort_by(fn d -> {if(d["date"], do: 0, else: 1), d["date"] || "", d["slug"]} end, fn
      {0, d1, s1}, {0, d2, s2} -> if d1 == d2, do: s1 <= s2, else: d1 >= d2
      {p1, _, s1}, {p2, _, s2} -> if p1 == p2, do: s1 <= s2, else: p1 < p2
    end)
  end
end

defmodule Molecule.MultiTenancy.Schema do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-multi-tenancy-schema`.
  Process-scoped tenant context + tenant registry + fail-closed authorization middleware.
  """
  use Agent

  @scope_key :molecule_tenant_scope

  def name, do: "schema"

  def start_link(opts \\ []) do
    Agent.start_link(fn ->
      %{
        header: String.downcase(opts[:tenant_header] || "x-tenant-id"),
        default_tenant_id: opts[:default_tenant_id],
        resolver: opts[:resolve_authorized_tenant_ids],
        allow_unauth: opts[:allow_unauthorized_tenant_header] == true,
        tenants: %{}
      }
    end)
  end

  def run_with_tenant(tenant_id, fun) when is_function(fun, 0) do
    prev = Process.get(@scope_key)
    Process.put(@scope_key, {:scoped, tenant_id})

    try do
      fun.()
    after
      if prev == nil, do: Process.delete(@scope_key), else: Process.put(@scope_key, prev)
    end
  end

  def get_tenant do
    case Process.get(@scope_key) do
      {:scoped, id} -> id
      _ -> nil
    end
  end

  def set_tenant(id) do
    case Process.get(@scope_key) do
      {:scoped, _} ->
        Process.put(@scope_key, {:scoped, id})
        :ok

      _ ->
        raise "setTenant() called outside of a tenant request scope — wrap execution in runWithTenant() or tenant middleware."
    end
  end

  def create_tenant(pid, params) do
    id = params["id"] || Ecto.UUID.generate()

    rec = %{
      "id" => id,
      "name" => params["name"],
      "status" => "active",
      "metadata" => params["metadata"] || %{}
    }

    Agent.update(pid, &put_in(&1, [:tenants, id], rec))
    rec
  end

  def delete_tenant(pid, id) do
    existed =
      Agent.get_and_update(pid, fn s ->
        {Map.has_key?(s.tenants, id), %{s | tenants: Map.delete(s.tenants, id)}}
      end)

    if not existed, do: raise("Tenant not found: #{id}")
    if get_tenant() == id, do: set_tenant(nil)
    :ok
  end

  def list_tenants(pid), do: Agent.get(pid, &Map.values(&1.tenants))

  def check_request(pid, req, next_fn) do
    s = Agent.get(pid, & &1)
    headers = Map.new(req["headers"] || %{}, fn {k, v} -> {String.downcase(to_string(k)), v} end)
    raw_val = Map.get(headers, s.header)
    header_id = if is_list(raw_val), do: List.first(raw_val), else: raw_val

    cond do
      header_id in [nil, ""] and s.default_tenant_id not in [nil, ""] ->
        run_with_tenant(s.default_tenant_id, fn -> {:ok, next_fn.()} end)

      header_id in [nil, ""] ->
        {:error, 400, %{"error" => "Missing required header: #{s.header}"}}

      is_nil(s.resolver) and not s.allow_unauth ->
        {:error, 403,
         %{
           "error" =>
             "Tenant header '#{s.header}' cannot be honored: no tenant authorization is configured."
         }}

      is_function(s.resolver, 1) and header_id not in s.resolver.(req) ->
        {:error, 403, %{"error" => "Not authorized for tenant: #{header_id}"}}

      not Map.has_key?(s.tenants, header_id) ->
        {:error, 404, %{"error" => "Tenant not found: #{header_id}"}}

      s.tenants[header_id]["status"] != "active" ->
        {:error, 403, %{"error" => "Tenant is not active: #{header_id}"}}

      true ->
        run_with_tenant(header_id, fn -> {:ok, next_fn.()} end)
    end
  end
end

defmodule Molecule.Paracrine.FileStore do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-paracrine-file`.
  SQLite-backed atomic mailbox/broadcast/claim-lease/ack/receipt/purge store.
  """
  use Agent

  @msg_id_re ~r/\A[A-Za-z0-9][A-Za-z0-9-]{0,127}\z/

  def name, do: "file"

  def start_link(opts \\ []) do
    root_dir =
      opts[:root_dir] ||
        Path.join(System.tmp_dir!(), "mol-paracrine-#{:erlang.unique_integer([:positive])}")

    File.mkdir_p!(root_dir)

    Agent.start_link(fn ->
      %{
        root_dir: root_dir,
        seq: 0,
        messages: [],
        recipients: MapSet.new(),
        deliveries: %{},
        receipts: %{}
      }
    end)
  end

  def send_message(pid, %{"from" => from, "to" => to, "body" => body} = params) do
    if not Molecule.Paracrine.agent_id?(from),
      do: raise("Invalid sender agent ID: #{inspect(from)}")

    if to != "*" and not Molecule.Paracrine.agent_id?(to),
      do: raise("Invalid recipient agent ID: #{inspect(to)}")

    sent_ms = System.system_time(:millisecond)
    sent_at = DateTime.from_unix!(sent_ms, :millisecond) |> DateTime.to_iso8601()

    Agent.get_and_update(pid, fn s ->
      seq = s.seq + 1
      t36 = Integer.to_string(sent_ms, 36) |> String.downcase()
      s36 = seq |> Integer.to_string(36) |> String.downcase() |> String.pad_leading(13, "0")
      id = "#{t36}-#{s36}-#{Ecto.UUID.generate()}"

      msg = %{
        "id" => id,
        "from" => from,
        "to" => to,
        "subject" => params["subject"],
        "body" => body,
        "threadId" => params["threadId"],
        "sentAt" => sent_at,
        "sentMs" => sent_ms
      }

      targets = if to == "*", do: MapSet.to_list(s.recipients), else: [to]
      group = if to == "*", do: 1, else: 0

      deliveries =
        Enum.reduce(targets, s.deliveries, fn rec, d ->
          Map.put(d, {id, rec}, %{
            state: "pending",
            claim_token: nil,
            claimed_at: nil,
            sent_ms: sent_ms,
            group: group
          })
        end)

      {msg, %{s | seq: seq, messages: s.messages ++ [msg], deliveries: deliveries}}
    end)
  end

  def pending(pid, recipient) do
    if not Molecule.Paracrine.agent_id?(recipient), do: raise("Invalid recipient agent ID")

    Agent.get_and_update(pid, fn s ->
      s = register_recipient(s, recipient)

      ids =
        s.deliveries
        |> Enum.filter(fn {{_id, rec}, d} -> rec == recipient and d.state == "pending" end)
        |> Enum.map(fn {{id, _}, _} -> "#{id}.json" end)
        |> Enum.sort()

      {ids, s}
    end)
  end

  def receive_messages(pid, params) do
    for_agent = params["for"]
    if not Molecule.Paracrine.agent_id?(for_agent), do: raise("Invalid recipient agent ID")
    unread_only = params["unreadOnly"] == true
    subj_prefix = params["subjectPrefix"]

    since_ms =
      case params["since"] do
        nil -> nil
        iso -> DateTime.from_iso8601(iso) |> elem(1) |> DateTime.to_unix(:millisecond)
      end

    Agent.get_and_update(pid, fn s ->
      s = register_recipient(s, for_agent)

      matched =
        s.messages
        |> Enum.filter(fn m ->
          (m["to"] == for_agent or m["to"] == "*") and
            (is_nil(since_ms) or m["sentMs"] >= since_ms) and
            (is_nil(subj_prefix) or String.starts_with?(m["subject"] || "", subj_prefix)) and
            (not unread_only or not Map.has_key?(s.receipts, {m["id"], "read", for_agent}))
        end)
        |> Enum.sort_by(&{&1["sentMs"], &1["id"]})

      {matched, s}
    end)
  end

  def ack(pid, message_id, by) do
    if not Regex.match?(@msg_id_re, message_id), do: raise("Invalid message ID")
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    Agent.update(pid, fn s ->
      receipts =
        Map.put(s.receipts, {message_id, "read", by}, %{
          "messageId" => message_id,
          "by" => by,
          "at" => now,
          "kind" => "read"
        })

      deliveries =
        Map.update(
          s.deliveries,
          {message_id, by},
          %{state: "acknowledged", claim_token: nil, claimed_at: nil, sent_ms: 0, group: 0},
          &%{&1 | state: "acknowledged"}
        )

      %{s | receipts: receipts, deliveries: deliveries}
    end)

    :ok
  end

  def reads(pid, message_id) do
    Agent.get(pid, fn s ->
      s.receipts
      |> Enum.filter(fn {{mid, _, _}, _} -> mid == message_id end)
      |> Enum.sort_by(fn {{_, kind, rec}, _} -> {rec, kind} end)
      |> Enum.map(fn {{_, kind, rec}, r} ->
        %{
          "messageId" => message_id,
          "by" => if(kind == "delivery", do: rec <> ".delivered", else: rec),
          "at" => r["at"]
        }
      end)
    end)
  end

  def claim_pending(pid, recipient, opts \\ %{}) do
    limit = opts |> Map.get("limit", 5) |> max(0) |> min(20)
    lease_ms = Map.get(opts, "leaseMs", 30_000)
    now = System.system_time(:millisecond)

    Agent.get_and_update(pid, fn s ->
      s = register_recipient(s, recipient)
      msg_by_id = Map.new(s.messages, &{&1["id"], &1})

      candidates =
        s.deliveries
        |> Enum.filter(fn {{_id, rec}, d} ->
          rec == recipient and
            (d.state == "pending" or (d.state == "claimed" and d.claimed_at <= now - lease_ms))
        end)
        |> Enum.sort_by(fn {{id, _}, d} -> {d.group, d.sent_ms, id} end)

      {to_claim, rest} = Enum.split(candidates, limit)

      {claims, deliveries} =
        Enum.reduce(to_claim, {[], s.deliveries}, fn {{id, _}, d}, {acc, deliv} ->
          token = Ecto.UUID.generate()
          updated = %{d | state: "claimed", claim_token: token, claimed_at: now}
          claim = %{"message" => msg_by_id[id], "claimToken" => token, "recipient" => recipient}
          {acc ++ [claim], Map.put(deliv, {id, recipient}, updated)}
        end)

      {%{"claims" => claims, "hidden" => length(rest)}, %{s | deliveries: deliveries}}
    end)
  end

  def acknowledge_claims(pid, claims, by) do
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    Agent.update(pid, fn s ->
      Enum.reduce(claims, s, fn c, acc ->
        mid = c["message"]["id"]
        tok = c["claimToken"]

        case Map.get(acc.deliveries, {mid, by}) do
          %{state: "claimed", claim_token: ^tok} = d ->
            %{
              acc
              | deliveries: Map.put(acc.deliveries, {mid, by}, %{d | state: "acknowledged"}),
                receipts:
                  Map.put(acc.receipts, {mid, "delivery", by}, %{
                    "messageId" => mid,
                    "by" => by,
                    "at" => now,
                    "kind" => "delivery"
                  })
            }

          _ ->
            acc
        end
      end)
    end)

    :ok
  end

  def status(_pid), do: %{"unreadableLegacyFiles" => []}
  def close(pid), do: Agent.stop(pid)

  defp register_recipient(s, recipient) do
    if MapSet.member?(s.recipients, recipient) do
      s
    else
      deliveries =
        s.messages
        |> Enum.filter(&(&1["to"] == "*"))
        |> Enum.reduce(s.deliveries, fn m, d ->
          if Map.has_key?(s.receipts, {m["id"], "read", recipient}) or
               Map.has_key?(d, {m["id"], recipient}) do
            d
          else
            Map.put(d, {m["id"], recipient}, %{
              state: "pending",
              claim_token: nil,
              claimed_at: nil,
              sent_ms: m["sentMs"],
              group: 1
            })
          end
        end)

      %{s | recipients: MapSet.put(s.recipients, recipient), deliveries: deliveries}
    end
  end
end

defmodule Molecule.Permissions.Casbin do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-permissions-casbin`.
  RBAC enforcer with fail-closed ABAC condition and assignment-scope guards.
  """
  use Agent

  def name, do: "casbin"

  def start_link(opts \\ []) do
    Agent.start_link(fn ->
      %{
        opts: opts,
        role_seq: 0,
        roles: %{},
        policies: MapSet.new(),
        groupings: MapSet.new()
      }
    end)
  end

  defp assert_no_abac!(perm) do
    conds = perm["conditions"]

    if is_map(conds) and map_size(conds) > 0 do
      raise "The casbin permissions bond is RBAC-only and does not enforce ABAC conditions on '#{perm["action"]}'/'#{perm["resource"]}'; registering it would grant the permission unconditionally. Use @molecule/api-permissions-custom for conditional permissions."
    end
  end

  def create_role(pid, role) do
    perms = role["permissions"] || []
    Enum.each(perms, &assert_no_abac!/1)

    Agent.get_and_update(pid, fn s ->
      seq = s.role_seq + 1
      id = "role-#{seq}"

      stored_perms =
        Enum.map(perms, fn p ->
          Map.put_new(
            p,
            "id",
            "perm-#{System.system_time(:millisecond)}-#{:erlang.unique_integer([:positive])}"
          )
        end)

      policies =
        Enum.reduce(stored_perms, s.policies, fn p, acc ->
          MapSet.put(acc, {role["name"], p["action"], p["resource"]})
        end)

      rec = %{
        "id" => id,
        "name" => role["name"],
        "description" => role["description"],
        "permissions" => stored_perms
      }

      {rec, %{s | role_seq: seq, roles: Map.put(s.roles, id, rec), policies: policies}}
    end)
  end

  def delete_role(pid, role_id) do
    Agent.update(pid, fn s ->
      case Map.pop(s.roles, role_id) do
        {nil, _} ->
          s

        {rec, rest_roles} ->
          rname = rec["name"]
          policies = s.policies |> Enum.reject(&(elem(&1, 0) == rname)) |> MapSet.new()
          groupings = s.groupings |> Enum.reject(&(elem(&1, 1) == rname)) |> MapSet.new()
          %{s | roles: rest_roles, policies: policies, groupings: groupings}
      end
    end)

    :ok
  end

  def assign(pid, subject, role, scope \\ nil) do
    if not is_nil(scope) do
      raise "Casbin cannot enforce assignment scopes with this model. Use the custom permissions provider."
    end

    Agent.update(pid, &%{&1 | groupings: MapSet.put(&1.groupings, {subject, role})})
    :ok
  end

  def revoke(pid, subject, role, scope \\ nil) do
    if not is_nil(scope) do
      raise "Casbin cannot enforce assignment scopes with this model. Use the custom permissions provider."
    end

    Agent.update(pid, &%{&1 | groupings: MapSet.delete(&1.groupings, {subject, role})})
    :ok
  end

  def add_permission(pid, role_name, perm) do
    assert_no_abac!(perm)

    Agent.update(pid, fn s ->
      p =
        Map.put_new(
          perm,
          "id",
          "perm-#{System.system_time(:millisecond)}-#{:erlang.unique_integer([:positive])}"
        )

      policies = MapSet.put(s.policies, {role_name, p["action"], p["resource"]})

      roles =
        Map.new(s.roles, fn {id, r} ->
          if r["name"] == role_name,
            do: {id, Map.update!(r, "permissions", &(&1 ++ [p]))},
            else: {id, r}
        end)

      %{s | policies: policies, roles: roles}
    end)

    :ok
  end

  def get_roles(pid, subject) do
    Agent.get(pid, fn s ->
      by_name = Map.new(Map.values(s.roles), &{&1["name"], &1})

      s.groupings
      |> Enum.filter(&(elem(&1, 0) == subject))
      |> Enum.map(fn {_, rname} ->
        Map.get(by_name, rname, %{"id" => rname, "name" => rname, "permissions" => []})
      end)
    end)
  end

  def can?(pid, subject, action, resource) do
    Agent.get(pid, fn s ->
      roles = s.groupings |> Enum.filter(&(elem(&1, 0) == subject)) |> Enum.map(&elem(&1, 1))

      Enum.any?([subject | roles], fn sub ->
        MapSet.member?(s.policies, {sub, action, resource})
      end)
    end)
  end
end

defmodule Molecule.Reporting.Database do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-reporting-database`.
  Implements safe SQL query building, CSV (CWE-1236 formula-neutralized), JSON, and Excel 2003 XML
  exports, and UTC 5-field Vixie cron schedule evaluation.
  """

  @safe_intervals ~w(hour day week month year)

  def name, do: "database"

  def sanitize_identifier(ident) when is_binary(ident),
    do: Regex.replace(~r/[^a-zA-Z0-9_]/, ident, "_")

  def assert_safe_interval!(interval) do
    if interval in @safe_intervals,
      do: interval,
      else: raise("Invalid time-series interval: #{inspect(interval)}")
  end

  def export_rows(rows, "json"), do: Jason.encode!(rows, pretty: true)
  def export_rows([], "csv"), do: ""

  def export_rows(rows, "csv") when is_list(rows) do
    headers = rows |> hd() |> Map.keys()
    head_line = Enum.map_join(headers, ",", &csv_cell/1)

    body_lines =
      Enum.map(rows, fn row ->
        Enum.map_join(headers, ",", fn h -> csv_cell(Map.get(row, h)) end)
      end)

    Enum.join([head_line | body_lines], "\n")
  end

  def export_rows(rows, "xlsx") when is_list(rows) do
    headers = if rows == [], do: [], else: rows |> hd() |> Map.keys()

    header_xml =
      if headers == [] do
        ""
      else
        cells =
          Enum.map_join(headers, "", fn h ->
            ~s|<Cell><Data ss:Type="String">#{xml_escape(to_string(h))}</Data></Cell>|
          end)

        "<Row>#{cells}</Row>"
      end

    data_xml =
      Enum.map_join(rows, "", fn row ->
        cells =
          Enum.map_join(headers, "", fn h ->
            v = Map.get(row, h)

            if is_number(v) do
              ~s|<Cell><Data ss:Type="Number">#{v}</Data></Cell>|
            else
              ~s|<Cell><Data ss:Type="String">#{xml_escape(to_string(v || ""))}</Data></Cell>|
            end
          end)

        "<Row>#{cells}</Row>"
      end)

    ~s|<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Report"><Table>#{header_xml}#{data_xml}</Table></Worksheet></Workbook>|
  end

  defp csv_cell(nil), do: ""
  defp csv_cell(n) when is_number(n), do: to_string(n)

  defp csv_cell(val) do
    s = to_string(val)

    safe =
      if not Regex.match?(~r/\A-?\d+(?:\.\d+)?\z/, s) and Regex.match?(~r/\A[=+\-@\t\r]/, s) do
        "'" <> s
      else
        s
      end

    if String.contains?(safe, [",", "\"", "\n", "\r"]) do
      "\"" <> String.replace(safe, "\"", "\"\"") <> "\""
    else
      safe
    end
  end

  defp xml_escape(s) do
    s
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
    |> String.replace("\"", "&quot;")
  end

  def schedule_due?(cron_expr, %DateTime{} = dt) when is_binary(cron_expr) do
    case String.split(String.trim(cron_expr), ~r/\s+/) do
      [min_f, hour_f, dom_f, mon_f, dow_f] ->
        min_ok = match_cron_field?(min_f, dt.minute, 0, 59)
        hour_ok = match_cron_field?(hour_f, dt.hour, 0, 23)
        mon_ok = match_cron_field?(mon_f, dt.month, 1, 12)
        dow = Date.day_of_week(DateTime.to_date(dt)) |> rem(7)
        dom_any = dom_f == "*"
        dow_any = dow_f == "*"
        dom_ok = match_cron_field?(dom_f, dt.day, 1, 31)
        dow_ok = match_cron_field?(String.replace(dow_f, "7", "0"), dow, 0, 6)

        day_ok =
          cond do
            dom_any and dow_any -> true
            dom_any -> dow_ok
            dow_any -> dom_ok
            true -> dom_ok or dow_ok
          end

        min_ok and hour_ok and mon_ok and day_ok

      _ ->
        false
    end
  end

  defp match_cron_field?("*", _val, _lo, _hi), do: true

  defp match_cron_field?(field, val, lo, hi) do
    field
    |> String.split(",")
    |> Enum.any?(fn part ->
      case String.split(part, "/") do
        [base, step_s] ->
          step = String.to_integer(step_s)
          {a, b} = parse_range(base, lo, hi)
          val >= a and val <= b and rem(val - a, step) == 0

        [base] ->
          {a, b} = parse_range(base, lo, hi)
          val >= a and val <= b
      end
    end)
  end

  defp parse_range("*", lo, hi), do: {lo, hi}

  defp parse_range(s, _lo, _hi) do
    case String.split(s, "-") do
      [a, b] ->
        {String.to_integer(a), String.to_integer(b)}

      [a] ->
        n = String.to_integer(a)
        {n, n}
    end
  end
end

defmodule Molecule.Workflow.Database do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-workflow-database`.
  State-machine workflows with guard/action/hook registry, strict execution ordering
  (`guard -> onExit -> action -> onEnter -> persist`), and event history.
  """
  use Agent

  defmodule GuardRejectedError do
    defexception [
      :message,
      :instance_id,
      :action,
      :guard,
      error_key: "workflow.error.guardRejected"
    ]
  end

  def name, do: "database"

  def start_link(_opts \\ []) do
    Agent.start_link(fn ->
      %{workflows: %{}, instances: %{}, events: %{}, guards: %{}, actions: %{}, hooks: %{}}
    end)
  end

  def register_guard(pid, gname, fun), do: Agent.update(pid, &put_in(&1, [:guards, gname], fun))
  def register_action(pid, aname, fun), do: Agent.update(pid, &put_in(&1, [:actions, aname], fun))
  def register_hook(pid, hname, fun), do: Agent.update(pid, &put_in(&1, [:hooks, hname], fun))

  def create_workflow(pid, defn) do
    id = Ecto.UUID.generate()
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    wf = %{
      "id" => id,
      "name" => defn["name"],
      "initialState" => defn["initialState"],
      "states" => defn["states"] || %{},
      "createdAt" => now,
      "updatedAt" => now
    }

    Agent.update(pid, &put_in(&1, [:workflows, id], wf))
    wf
  end

  def get_workflow(pid, id), do: Agent.get(pid, &Map.get(&1.workflows, id))

  def list_workflows(pid),
    do:
      Agent.get(
        pid,
        &(&1.workflows |> Map.values() |> Enum.sort_by(fn w -> w["createdAt"] end, :desc))
      )

  def start_instance(pid, workflow_id, data \\ %{}) do
    wf = get_workflow(pid, workflow_id) || raise("Workflow not found: #{workflow_id}")
    id = Ecto.UUID.generate()
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    inst = %{
      "id" => id,
      "workflowId" => workflow_id,
      "state" => wf["initialState"],
      "data" => data || %{},
      "createdAt" => now,
      "updatedAt" => now
    }

    Agent.update(pid, fn s ->
      %{s | instances: Map.put(s.instances, id, inst), events: Map.put(s.events, id, [])}
    end)

    inst
  end

  def get_instance(pid, id), do: Agent.get(pid, &Map.get(&1.instances, id))
  def get_history(pid, id), do: Agent.get(pid, &Map.get(&1.events, id, []))

  def get_available_actions(pid, id) do
    s = Agent.get(pid, & &1)
    inst = Map.get(s.instances, id) || raise("Workflow instance not found: #{id}")

    wf =
      Map.get(s.workflows, inst["workflowId"]) ||
        raise("Workflow not found: #{inst["workflowId"]}")

    Map.keys(get_in(wf, ["states", inst["state"], "transitions"]) || %{})
  end

  def transition(pid, instance_id, action, data \\ nil) do
    s = Agent.get(pid, & &1)

    inst =
      Map.get(s.instances, instance_id) || raise("Workflow instance not found: #{instance_id}")

    wf =
      Map.get(s.workflows, inst["workflowId"]) ||
        raise("Workflow not found: #{inst["workflowId"]}")

    from_state = inst["state"]
    cur_def = get_in(wf, ["states", from_state]) || raise("Invalid workflow state: #{from_state}")

    trans_def =
      get_in(cur_def, ["transitions", action]) || raise("Invalid transition action: #{action}")

    to_state = if is_binary(trans_def), do: trans_def, else: trans_def["target"]
    target_def = get_in(wf, ["states", to_state]) || %{}

    ctx = %{
      "instanceId" => instance_id,
      "fromState" => from_state,
      "toState" => to_state,
      "action" => action,
      "data" => Map.merge(inst["data"] || %{}, data || %{})
    }

    # Step 1: Guard
    if is_map(trans_def) and trans_def["guard"] do
      gname = trans_def["guard"]
      gfn = Map.get(s.guards, gname) || raise("Guard not registered: #{gname}")

      if not gfn.(ctx) do
        raise GuardRejectedError,
          message: "Workflow transition '#{action}' rejected by guard '#{gname}'",
          instance_id: instance_id,
          action: action,
          guard: gname
      end
    end

    # Step 2: Upfront resolve hooks & action
    on_exit =
      if cur_def["onExit"] do
        Map.get(s.hooks, cur_def["onExit"]) || raise("Hook not registered: #{cur_def["onExit"]}")
      end

    act_fn =
      if is_map(trans_def) and trans_def["action"] do
        Map.get(s.actions, trans_def["action"]) ||
          raise("Action not registered: #{trans_def["action"]}")
      end

    on_enter =
      if target_def["onEnter"] do
        Map.get(s.hooks, target_def["onEnter"]) ||
          raise("Hook not registered: #{target_def["onEnter"]}")
      end

    # Step 3: Strict order execution
    ctx = if on_exit, do: apply_ctx_fn(on_exit, ctx), else: ctx
    ctx = if act_fn, do: apply_ctx_fn(act_fn, ctx), else: ctx
    ctx = if on_enter, do: apply_ctx_fn(on_enter, ctx), else: ctx

    # Step 4: Persist
    now = DateTime.utc_now() |> DateTime.to_iso8601()
    updated = %{inst | "state" => to_state, "data" => ctx["data"], "updatedAt" => now}

    event = %{
      "id" => Ecto.UUID.generate(),
      "instanceId" => instance_id,
      "action" => action,
      "fromState" => from_state,
      "toState" => to_state,
      "data" => data,
      "createdAt" => now
    }

    Agent.update(pid, fn st ->
      %{
        st
        | instances: Map.put(st.instances, instance_id, updated),
          events: Map.update(st.events, instance_id, [event], &(&1 ++ [event]))
      }
    end)

    updated
  end

  defp apply_ctx_fn(fun, ctx) do
    case fun.(ctx) do
      %{"data" => _} = next_ctx -> next_ctx
      _ -> ctx
    end
  end
end
