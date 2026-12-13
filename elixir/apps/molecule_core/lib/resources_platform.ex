defmodule Molecule.Resources.Store do
  @moduledoc false

  def start_link(initial \\ %{}) do
    Agent.start_link(fn -> initial end)
  end

  def stop(pid), do: Agent.stop(pid)

  def list(pid, table), do: Agent.get(pid, &Map.get(&1, table, []))

  def put(pid, table, row) do
    Agent.update(pid, fn s ->
      rows = Map.get(s, table, [])
      Map.put(s, table, rows ++ [row])
    end)

    row
  end

  def upsert(pid, table, match_fn, row) do
    Agent.update(pid, fn s ->
      rows = Map.get(s, table, [])

      updated =
        if Enum.any?(rows, match_fn) do
          Enum.map(rows, fn r -> if match_fn.(r), do: row, else: r end)
        else
          rows ++ [row]
        end

      Map.put(s, table, updated)
    end)

    row
  end

  def update(pid, table, match_fn, fun) do
    Agent.get_and_update(pid, fn s ->
      rows = Map.get(s, table, [])

      {updated, found} =
        Enum.map_reduce(rows, nil, fn r, acc ->
          if match_fn.(r) do
            nr = fun.(r)
            {nr, nr}
          else
            {r, acc}
          end
        end)

      {found, Map.put(s, table, updated)}
    end)
  end

  def delete(pid, table, match_fn) do
    Agent.get_and_update(pid, fn s ->
      rows = Map.get(s, table, [])
      {removed, kept} = Enum.split_with(rows, match_fn)
      {length(removed), Map.put(s, table, kept)}
    end)
  end

  def now_iso, do: DateTime.utc_now() |> DateTime.to_iso8601()
  def uuid, do: Ecto.UUID.generate()
end

defmodule Molecule.Resources.ApiKey do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-api-key`.
  Generates prefixed CSPRNG API keys, hashes via SHA-256, masks tails,
  verifies with constant-time comparison, and rotates/revokes keys.
  """
  alias Molecule.Resources.Store

  @default_prefix "sk_"
  @plaintext_bytes 32
  @masked_tail_length 4

  def default_prefix, do: @default_prefix
  def plaintext_bytes, do: @plaintext_bytes
  def masked_tail_length, do: @masked_tail_length

  def generate_plaintext_token(prefix \\ @default_prefix) do
    prefix <> Base.url_encode64(:crypto.strong_rand_bytes(@plaintext_bytes), padding: false)
  end

  def hash_plaintext_token(plaintext) when is_binary(plaintext) do
    :crypto.hash(:sha256, plaintext) |> Base.encode16(case: :lower)
  end

  def hash_plaintext_token(_), do: hash_plaintext_token("")

  def mask_plaintext_token(plaintext, prefix \\ nil) when is_binary(plaintext) do
    p =
      prefix ||
        case Regex.run(~r/\A([a-z]+(?:_[a-z]+)*_)/, plaintext) do
          [_, m] -> m
          _ -> @default_prefix
        end

    tail = String.slice(plaintext, -@masked_tail_length, @masked_tail_length)
    "#{p}…#{tail}"
  end

  def constant_time_equal?(a, b) when is_binary(a) and is_binary(b) do
    max_len = max(byte_size(a), byte_size(b))
    pa = a <> :binary.copy(<<0>>, max_len - byte_size(a))
    pb = b <> :binary.copy(<<0>>, max_len - byte_size(b))
    :crypto.hash_equals(pa, pb) and byte_size(a) == byte_size(b)
  end

  def constant_time_equal?(_, _), do: false

  def create_api_key(store, input) do
    prefix = input["prefix"] || @default_prefix
    plaintext = generate_plaintext_token(prefix)
    hashed = hash_plaintext_token(plaintext)
    masked = mask_plaintext_token(plaintext, prefix)
    now = Store.now_iso()

    row = %{
      "id" => Store.uuid(),
      "created_at" => now,
      "user_id" => input["user_id"],
      "name" => input["name"],
      "hashed_token" => hashed,
      "masked" => masked,
      "scopes" => input["scopes"] || [],
      "last_used_at" => nil,
      "expires_at" => input["expires_at"],
      "revoked_at" => nil,
      "version" => 1
    }

    Store.put(store, :api_keys, row)
    %{"apiKey" => row, "plaintext" => plaintext}
  end

  def verify_api_key(store, plaintext) do
    hashed = hash_plaintext_token(if is_binary(plaintext), do: plaintext, else: "")
    now = DateTime.utc_now()

    store
    |> Store.list(:api_keys)
    |> Enum.find(fn row ->
      constant_time_equal?(row["hashed_token"], hashed) and
        row["revoked_at"] == nil and
        not expired?(row["expires_at"], now)
    end)
  end

  def revoke_api_key(store, id) do
    Store.update(store, :api_keys, &(&1["id"] == id), &Map.put(&1, "revoked_at", Store.now_iso()))
  end

  def record_api_key_use(store, id) do
    Store.update(
      store,
      :api_keys,
      &(&1["id"] == id),
      &Map.put(&1, "last_used_at", Store.now_iso())
    )
  end

  def rotate_api_key(store, id) do
    existing = Store.list(store, :api_keys) |> Enum.find(&(&1["id"] == id))
    if existing == nil, do: raise("API key not found")
    revoke_api_key(store, id)

    create_api_key(store, %{
      "user_id" => existing["user_id"],
      "name" => existing["name"],
      "scopes" => existing["scopes"],
      "expires_at" => existing["expires_at"]
    })
  end

  defp expired?(nil, _now), do: false

  defp expired?(iso, now) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> DateTime.compare(dt, now) != :gt
      _ -> true
    end
  end
end

defmodule Molecule.Resources.DeviceAuthToken do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-device-auth-token`.
  Device-scoped prefixed tokens (`dvt_`) with SHA-256 hashing, tail masking,
  IP tracking, listing, revocation, and rotation.
  """
  alias Molecule.Resources.{ApiKey, Store}

  @default_prefix "dvt_"

  def default_prefix, do: @default_prefix

  def generate_plaintext_token(prefix \\ @default_prefix),
    do: ApiKey.generate_plaintext_token(prefix)

  def hash_plaintext_token(p), do: ApiKey.hash_plaintext_token(p)

  def mask_plaintext_token(p, prefix \\ nil) do
    p_eff =
      prefix ||
        case Regex.run(~r/\A([a-z]+(?:_[a-z]+)*_)/, p) do
          [_, m] -> m
          _ -> @default_prefix
        end

    ApiKey.mask_plaintext_token(p, p_eff)
  end

  def constant_time_equal?(a, b), do: ApiKey.constant_time_equal?(a, b)

  def issue_token(store, input) do
    prefix = input["prefix"] || @default_prefix
    plaintext = generate_plaintext_token(prefix)
    now = Store.now_iso()

    row = %{
      "id" => Store.uuid(),
      "created_at" => now,
      "device_id" => input["device_id"],
      "hashed_token" => hash_plaintext_token(plaintext),
      "masked" => mask_plaintext_token(plaintext, prefix),
      "scopes" => input["scopes"] || [],
      "last_used_at" => nil,
      "last_used_ip" => nil,
      "expires_at" => input["expires_at"],
      "revoked_at" => nil,
      "version" => 1
    }

    Store.put(store, :device_auth_tokens, row)
    %{"token" => row, "plaintext" => plaintext}
  end

  def verify_token(store, plaintext) do
    hashed = hash_plaintext_token(if is_binary(plaintext), do: plaintext, else: "")
    now = DateTime.utc_now()

    store
    |> Store.list(:device_auth_tokens)
    |> Enum.find(fn row ->
      constant_time_equal?(row["hashed_token"], hashed) and
        row["revoked_at"] == nil and
        case row["expires_at"] do
          nil ->
            true

          iso ->
            case DateTime.from_iso8601(iso) do
              {:ok, dt, _} -> DateTime.compare(dt, now) == :gt
              _ -> false
            end
        end
    end)
  end

  def record_token_use(store, id, ip \\ nil) do
    Store.update(store, :device_auth_tokens, &(&1["id"] == id), fn row ->
      row = Map.put(row, "last_used_at", Store.now_iso())
      if is_binary(ip) and ip != "", do: Map.put(row, "last_used_ip", ip), else: row
    end)
  end

  def revoke_token(store, id) do
    Store.update(
      store,
      :device_auth_tokens,
      &(&1["id"] == id),
      &Map.put(&1, "revoked_at", Store.now_iso())
    )
  end

  def list_tokens(store, device_id) do
    store
    |> Store.list(:device_auth_tokens)
    |> Enum.filter(&(&1["device_id"] == device_id))
    |> Enum.sort_by(& &1["created_at"], :desc)
  end

  def rotate_token(store, id) do
    existing = Store.list(store, :device_auth_tokens) |> Enum.find(&(&1["id"] == id))
    if existing == nil, do: raise("Device auth token not found")
    revoke_token(store, id)

    issue_token(store, %{
      "device_id" => existing["device_id"],
      "scopes" => existing["scopes"],
      "expires_at" => existing["expires_at"]
    })
  end
end

defmodule Molecule.Resources.FeatureFlag do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-feature-flag`.
  Owner-scoped feature flags and prioritized targeting rules.
  """
  alias Molecule.Resources.Store

  @flag_types ~w(boolean multivariate string number)
  @flag_states ~w(on off killed scheduled)

  def flag_types, do: @flag_types
  def flag_states, do: @flag_states

  def create_flag(store, user_id, input) do
    key = input["key"] || raise("key required")
    if not Regex.match?(~r/\A[a-zA-Z0-9_.-]{1,120}\z/, key), do: raise("invalid flag key")
    now = Store.now_iso()

    row = %{
      "id" => Store.uuid(),
      "user_id" => user_id,
      "project_id" => input["project_id"],
      "key" => key,
      "name" => input["name"],
      "description" => input["description"],
      "flag_type" => input["flag_type"] || "boolean",
      "default_value" => input["default_value"],
      "rollout_percentage" => input["rollout_percentage"] || 0,
      "is_enabled" => input["is_enabled"] == true,
      "state" => "off",
      "environment" => input["environment"] || "production",
      "stale_days" => input["stale_days"] || 30,
      "created_at" => now,
      "updated_at" => now
    }

    Store.put(store, :feature_flags, row)
  end

  def list_flags(store, user_id, opts \\ %{}) do
    page = max(1, opts["page"] || 1)
    limit = min(200, max(1, opts["limit"] || 50))

    rows =
      store
      |> Store.list(:feature_flags)
      |> Enum.filter(fn f ->
        f["user_id"] == user_id and
          (opts["environment"] == nil or f["environment"] == opts["environment"]) and
          (opts["state"] == nil or f["state"] == opts["state"]) and
          (opts["project_id"] == nil or f["project_id"] == opts["project_id"])
      end)
      |> Enum.sort_by(&{&1["updated_at"], &1["created_at"]}, :desc)

    %{
      "data" => rows |> Enum.drop((page - 1) * limit) |> Enum.take(limit),
      "total" => length(rows),
      "page" => page,
      "limit" => limit
    }
  end

  def update_flag(store, user_id, id, patch) do
    allowed =
      ~w(name description default_value rollout_percentage is_enabled state environment stale_days)

    Store.update(store, :feature_flags, &(&1["id"] == id and &1["user_id"] == user_id), fn row ->
      row |> Map.merge(Map.take(patch, allowed)) |> Map.put("updated_at", Store.now_iso())
    end)
  end

  def delete_flag(store, user_id, id) do
    cnt = Store.delete(store, :feature_flags, &(&1["id"] == id and &1["user_id"] == user_id))
    if cnt > 0, do: Store.delete(store, :feature_flag_rules, &(&1["flag_id"] == id))
    cnt > 0
  end

  def add_rule(store, user_id, flag_id, input) do
    flag =
      Store.list(store, :feature_flags)
      |> Enum.find(&(&1["id"] == flag_id and &1["user_id"] == user_id))

    if flag == nil do
      nil
    else
      rule = %{
        "id" => Store.uuid(),
        "flag_id" => flag_id,
        "attribute" => input["attribute"],
        "operator" => input["operator"],
        "value" => input["value"],
        "serve_value" => input["serve_value"],
        "priority" => input["priority"] || 100,
        "description" => input["description"],
        "created_at" => Store.now_iso()
      }

      Store.put(store, :feature_flag_rules, rule)
    end
  end

  def list_rules(store, flag_id) do
    store
    |> Store.list(:feature_flag_rules)
    |> Enum.filter(&(&1["flag_id"] == flag_id))
    |> Enum.sort_by(& &1["priority"], :asc)
  end
end

defmodule Molecule.Resources.Firmware do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-firmware`.
  Manages firmware versions, publishing, device/fleet rollouts, and per-device rollout progress.
  """
  alias Molecule.Resources.Store

  def create_firmware(store, owner_id, input) do
    now = Store.now_iso()

    row = %{
      "id" => Store.uuid(),
      "owner_id" => owner_id,
      "version" => input["version"],
      "device_type" => input["device_type"],
      "release_notes" => input["release_notes"] || "",
      "download_url" => input["download_url"],
      "checksum" => input["checksum"],
      "file_size" => input["file_size"] || 0,
      "status" => "draft",
      "released_at" => nil,
      "created_at" => now,
      "updated_at" => now
    }

    Store.put(store, :firmware_versions, row)
  end

  def publish_firmware(store, owner_id, id) do
    now = Store.now_iso()

    Store.update(
      store,
      :firmware_versions,
      &(&1["id"] == id and &1["owner_id"] == owner_id),
      fn r ->
        %{r | "status" => "published", "released_at" => now, "updated_at" => now}
      end
    )
  end

  def create_rollout(store, owner_id, input) do
    fw =
      Store.list(store, :firmware_versions)
      |> Enum.find(&(&1["id"] == input["firmware_id"] and &1["owner_id"] == owner_id))

    cond do
      fw == nil ->
        {:error, :not_found}

      fw["status"] != "published" ->
        {:error, :not_published}

      (input["device_ids"] || []) == [] ->
        {:error, :targets_required}

      true ->
        targets = Enum.uniq(input["device_ids"])
        now = Store.now_iso()
        rid = Store.uuid()

        rollout = %{
          "id" => rid,
          "owner_id" => owner_id,
          "firmware_id" => fw["id"],
          "fleet_id" => input["fleet_id"],
          "device_ids" => targets,
          "strategy" => input["strategy"] || "immediate",
          "status" => "active",
          "target_count" => length(targets),
          "completed_count" => 0,
          "failed_count" => 0,
          "progress_percent" => 0,
          "created_at" => now,
          "updated_at" => now
        }

        Store.put(store, :firmware_rollouts, rollout)

        Enum.each(targets, fn dev_id ->
          Store.put(store, :firmware_tasks, %{
            "id" => Store.uuid(),
            "rollout_id" => rid,
            "firmware_id" => fw["id"],
            "device_id" => dev_id,
            "status" => "pending",
            "error_message" => nil,
            "completed_at" => nil,
            "created_at" => now,
            "updated_at" => now
          })
        end)

        {:ok, rollout}
    end
  end

  def record_device_status(store, rollout_id, device_id, status, error_message \\ nil) do
    now = Store.now_iso()

    task =
      Store.update(
        store,
        :firmware_tasks,
        &(&1["rollout_id"] == rollout_id and &1["device_id"] == device_id),
        fn t ->
          comp_at = if status in ["completed", "failed"], do: t["completed_at"] || now, else: nil

          %{
            t
            | "status" => status,
              "error_message" => error_message,
              "completed_at" => comp_at,
              "updated_at" => now
          }
        end
      )

    if task == nil do
      {:error, :task_not_found}
    else
      tasks = Store.list(store, :firmware_tasks) |> Enum.filter(&(&1["rollout_id"] == rollout_id))
      comp = Enum.count(tasks, &(&1["status"] == "completed"))
      fail = Enum.count(tasks, &(&1["status"] == "failed"))
      done = comp + fail
      target = length(tasks)
      pct = if target > 0, do: min(100, round(done * 100 / target)), else: 100

      updated =
        Store.update(store, :firmware_rollouts, &(&1["id"] == rollout_id), fn r ->
          next_status =
            cond do
              r["status"] == "canceled" -> "canceled"
              done >= target and fail > 0 -> "failed"
              done >= target -> "completed"
              true -> "active"
            end

          %{
            r
            | "completed_count" => comp,
              "failed_count" => fail,
              "progress_percent" => pct,
              "status" => next_status,
              "updated_at" => now
          }
        end)

      {:ok, updated}
    end
  end
end

defmodule Molecule.Resources.Share do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-share`.
  Role-ranked resource sharing (`viewer < commenter < editor < owner`), effective
  role resolution across user/team/public principals, expiry checks, and share links.
  """
  alias Molecule.Resources.Store

  @roles ~w(viewer commenter editor owner)
  @rank %{"viewer" => 0, "commenter" => 1, "editor" => 2, "owner" => 3}

  def share_roles, do: @roles
  def compare_roles(a, b), do: Map.fetch!(@rank, a) - Map.fetch!(@rank, b)

  def role_satisfies?(actual, required) when is_binary(actual),
    do: compare_roles(actual, required) >= 0

  def role_satisfies?(_, _), do: false

  def expired?(iso, now \\ DateTime.utc_now())
  def expired?(nil, _now), do: false

  def expired?(iso, now) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> DateTime.compare(dt, now) != :gt
      _ -> true
    end
  end

  def generate_slug, do: :crypto.strong_rand_bytes(16) |> Base.encode16(case: :lower)

  def grant_share(store, input) do
    now = Store.now_iso()

    existing =
      Store.list(store, :shares)
      |> Enum.find(fn s ->
        s["resourceType"] == input["resourceType"] and
          s["resourceId"] == input["resourceId"] and
          s["principalType"] == input["principalType"] and
          s["principalId"] == input["principalId"]
      end)

    row =
      if existing do
        %{
          existing
          | "role" => input["role"],
            "expiresAt" => input["expiresAt"],
            "updatedAt" => now
        }
      else
        %{
          "id" => Store.uuid(),
          "resourceType" => input["resourceType"],
          "resourceId" => input["resourceId"],
          "principalType" => input["principalType"],
          "principalId" => input["principalId"],
          "role" => input["role"],
          "grantedBy" => input["grantedBy"],
          "expiresAt" => input["expiresAt"],
          "createdAt" => now,
          "updatedAt" => now
        }
      end

    Store.upsert(store, :shares, &(&1["id"] == row["id"]), row)
  end

  def get_effective_role(
        store,
        res_type,
        res_id,
        user_id,
        team_ids \\ [],
        now \\ DateTime.utc_now()
      ) do
    store
    |> Store.list(:shares)
    |> Enum.filter(fn s ->
      s["resourceType"] == res_type and s["resourceId"] == res_id and
        not expired?(s["expiresAt"], now) and
        ((s["principalType"] == "user" and s["principalId"] == user_id) or
           (s["principalType"] == "team" and s["principalId"] in team_ids) or
           (s["principalType"] == "public" and s["principalId"] == "*"))
    end)
    |> Enum.map(& &1["role"])
    |> Enum.max_by(&Map.fetch!(@rank, &1), fn -> nil end)
  end

  def create_share_link(store, input) do
    now = Store.now_iso()

    row = %{
      "id" => Store.uuid(),
      "resourceType" => input["resourceType"],
      "resourceId" => input["resourceId"],
      "slug" => generate_slug(),
      "role" => input["role"],
      "createdBy" => input["createdBy"],
      "expiresAt" => input["expiresAt"],
      "revokedAt" => nil,
      "createdAt" => now,
      "updatedAt" => now
    }

    Store.put(store, :share_links, row)
  end

  def resolve_share_link(store, slug, now \\ DateTime.utc_now()) do
    store
    |> Store.list(:share_links)
    |> Enum.find(
      &(&1["slug"] == slug and &1["revokedAt"] == nil and not expired?(&1["expiresAt"], now))
    )
  end

  def revoke_share_link(store, id) do
    Store.update(store, :share_links, &(&1["id"] == id), fn l ->
      if l["revokedAt"] == nil,
        do: %{l | "revokedAt" => Store.now_iso(), "updatedAt" => Store.now_iso()},
        else: l
    end)
  end
end

defmodule Molecule.Resources.StatusPage do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-status-page`.
  Tracks monitored services, health checks, aggregate status rollup, incidents, and uptime windows.
  """
  alias Molecule.Resources.Store

  def create_service(store, input) do
    uri = URI.parse(input["url"] || "")

    if uri.scheme not in ["http", "https"] or uri.userinfo != nil or uri.host in [nil, ""] do
      raise "status.error.validationFailed"
    end

    now = Store.now_iso()

    row = %{
      "id" => Store.uuid(),
      "name" => input["name"],
      "url" => input["url"],
      "method" => input["method"] || "GET",
      "expectedStatus" => input["expectedStatus"] || 200,
      "timeoutMs" => input["timeoutMs"] || 10_000,
      "intervalMs" => input["intervalMs"] || 60_000,
      "groupName" => input["groupName"],
      "enabled" => Map.get(input, "enabled", true),
      "createdAt" => now,
      "updatedAt" => now
    }

    Store.put(store, :status_services, row)
  end

  def record_check(store, service_id, status, http_status, latency_ms, error \\ nil) do
    Store.put(store, :status_checks, %{
      "id" => Store.uuid(),
      "serviceId" => service_id,
      "status" => status,
      "httpStatus" => http_status,
      "latencyMs" => latency_ms,
      "error" => error,
      "checkedAt" => Store.now_iso()
    })
  end

  def get_status(store) do
    services =
      store
      |> Store.list(:status_services)
      |> Enum.filter(&(&1["enabled"] == true))
      |> Enum.sort_by(& &1["name"])

    checks = Store.list(store, :status_checks)

    svc_entries =
      Enum.map(services, fn svc ->
        latest =
          checks
          |> Enum.filter(&(&1["serviceId"] == svc["id"]))
          |> Enum.sort_by(& &1["checkedAt"], :desc)
          |> List.first()

        %{
          "id" => svc["id"],
          "name" => svc["name"],
          "status" => if(latest, do: latest["status"], else: "unknown"),
          "latencyMs" => if(latest, do: latest["latencyMs"], else: nil)
        }
      end)

    overall =
      cond do
        Enum.any?(svc_entries, &(&1["status"] == "down")) -> "down"
        Enum.any?(svc_entries, &(&1["status"] == "degraded")) -> "degraded"
        true -> "operational"
      end

    %{"status" => overall, "services" => svc_entries, "checkedAt" => Store.now_iso()}
  end

  def create_incident(store, input) do
    now = Store.now_iso()

    Store.put(store, :status_incidents, %{
      "id" => Store.uuid(),
      "serviceId" => input["serviceId"],
      "title" => input["title"],
      "description" => input["description"],
      "severity" => input["severity"],
      "status" => input["status"],
      "autoDetected" => input["autoDetected"] == true,
      "startedAt" => input["startedAt"] || now,
      "resolvedAt" => nil,
      "createdAt" => now,
      "updatedAt" => now
    })
  end
end

defmodule Molecule.Resources.VersionHistory do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-version-history`.
  Append-only version snapshots with deterministic key-by-key snapshot diffing,
  version restoration, and forward-ordered cross-version diffs.
  """
  alias Molecule.Resources.Store

  def json_equal?(a, b), do: a == b

  def diff_snapshots(before_val, after_val) when is_map(before_val) and is_map(after_val) do
    keys = MapSet.union(MapSet.new(Map.keys(before_val)), MapSet.new(Map.keys(after_val)))

    Enum.reduce(keys, %{}, fn k, acc ->
      in_b = Map.has_key?(before_val, k)
      in_a = Map.has_key?(after_val, k)
      vb = Map.get(before_val, k)
      va = Map.get(after_val, k)

      cond do
        in_b and in_a and json_equal?(vb, va) -> acc
        in_b and in_a -> Map.put(acc, k, %{"before" => vb, "after" => va})
        in_b -> Map.put(acc, k, %{"before" => vb})
        true -> Map.put(acc, k, %{"after" => va})
      end
    end)
  end

  def diff_snapshots(before_val, after_val) do
    if json_equal?(before_val, after_val),
      do: %{},
      else: %{"$value" => %{"before" => before_val, "after" => after_val}}
  end

  def create_version(store, res_type, res_id, snapshot, user_id \\ nil, reason \\ nil) do
    prev = get_latest_version(store, res_type, res_id)
    ver = if prev, do: prev["version"] + 1, else: 1
    changes = if prev, do: diff_snapshots(prev["snapshot"], snapshot), else: nil

    row = %{
      "id" => Store.uuid(),
      "resourceType" => res_type,
      "resourceId" => res_id,
      "version" => ver,
      "userId" => user_id,
      "snapshot" => snapshot,
      "changes" => changes,
      "reason" => reason,
      "createdAt" => Store.now_iso()
    }

    Store.put(store, :versions, row)
  end

  def get_latest_version(store, res_type, res_id) do
    store
    |> Store.list(:versions)
    |> Enum.filter(&(&1["resourceType"] == res_type and &1["resourceId"] == res_id))
    |> Enum.max_by(& &1["version"], fn -> nil end)
  end

  def restore_version(store, version_id, user_id, reason \\ nil) do
    target = Store.list(store, :versions) |> Enum.find(&(&1["id"] == version_id))

    if target == nil do
      nil
    else
      create_version(
        store,
        target["resourceType"],
        target["resourceId"],
        target["snapshot"],
        user_id,
        reason || "Restored from version #{target["version"]}"
      )
    end
  end

  def diff_versions(store, id_a, id_b) do
    va = Store.list(store, :versions) |> Enum.find(&(&1["id"] == id_a))
    vb = Store.list(store, :versions) |> Enum.find(&(&1["id"] == id_b))

    if va == nil or vb == nil or va["resourceType"] != vb["resourceType"] or
         va["resourceId"] != vb["resourceId"] do
      nil
    else
      {from_v, to_v} = if va["version"] <= vb["version"], do: {va, vb}, else: {vb, va}

      %{
        "from" => from_v,
        "to" => to_v,
        "changes" => diff_snapshots(from_v["snapshot"], to_v["snapshot"])
      }
    end
  end
end

defmodule Molecule.Resources.Trash do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-trash`.
  Soft-delete recycle bin with TTL expiry, fail-closed restore callbacks,
  audit-preserving soft purge, and expired item cleanup.
  """
  alias Molecule.Resources.Store

  def trash_item(store, res_type, res_id, user_id, snapshot, opts \\ %{}) do
    now = DateTime.utc_now()
    ttl_ms = opts["ttlMs"]

    expires =
      if is_integer(ttl_ms) and ttl_ms > 0,
        do: DateTime.add(now, ttl_ms, :millisecond) |> DateTime.to_iso8601(),
        else: nil

    Store.put(store, :trashed_items, %{
      "id" => Store.uuid(),
      "resourceType" => res_type,
      "resourceId" => res_id,
      "userId" => user_id,
      "snapshot" => snapshot,
      "reason" => opts["reason"],
      "trashedAt" => DateTime.to_iso8601(now),
      "expiresAt" => expires,
      "restoredAt" => nil,
      "restoredBy" => nil,
      "purgedAt" => nil
    })
  end

  def restore_from_trash(store, trash_id, user_id, callbacks \\ %{}) do
    item = Store.list(store, :trashed_items) |> Enum.find(&(&1["id"] == trash_id))

    cond do
      item == nil ->
        {:error, :not_found}

      item["restoredAt"] != nil or item["purgedAt"] != nil ->
        {:error, :already_resolved}

      not is_function(callbacks[item["resourceType"]], 1) ->
        {:error, :no_restore_handler}

      true ->
        callbacks[item["resourceType"]].(item)

        updated =
          Store.update(store, :trashed_items, &(&1["id"] == trash_id), fn r ->
            %{r | "restoredAt" => Store.now_iso(), "restoredBy" => user_id}
          end)

        {:ok, updated}
    end
  end

  def purge_item(store, trash_id) do
    Store.update(store, :trashed_items, &(&1["id"] == trash_id and &1["purgedAt"] == nil), fn r ->
      %{r | "purgedAt" => Store.now_iso()}
    end)
  end

  def purge_expired(store, now \\ DateTime.utc_now()) do
    now_iso = DateTime.to_iso8601(now)
    items = Store.list(store, :trashed_items)

    expired_ids =
      items
      |> Enum.filter(fn i ->
        i["restoredAt"] == nil and i["purgedAt"] == nil and is_binary(i["expiresAt"]) and
          case DateTime.from_iso8601(i["expiresAt"]) do
            {:ok, dt, _} -> DateTime.compare(dt, now) != :gt
            _ -> false
          end
      end)
      |> MapSet.new(& &1["id"])

    Enum.each(expired_ids, fn id ->
      Store.update(store, :trashed_items, &(&1["id"] == id), &Map.put(&1, "purgedAt", now_iso))
    end)

    MapSet.size(expired_ids)
  end
end
