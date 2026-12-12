defmodule Molecule.DeployRollout.Default do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-deploy-rollout-default`.
  """

  @default_drain_ms 25_000
  @default_readiness_timeout_ms 120_000
  @default_soak_probe_ms 2_000
  @default_min_healthy 1

  defmodule RolloutAbortedError do
    defexception [
      :message,
      :role,
      :failed,
      :rolled_back,
      :rollback_failures,
      :outcome,
      error_key: "deploy-rollout.error.aborted"
    ]
  end

  def name, do: "default"

  def resolve_rollout_policy(policy \\ %{}) do
    replicas = policy["replicas"] || 1
    soak_ms = policy["soakMs"] || 0

    min_healthy =
      if is_number(policy["maxUnavailable"]) do
        max(1, replicas - floor(policy["maxUnavailable"]))
      else
        policy["minHealthy"] || @default_min_healthy
      end

    %{
      "replicas" => replicas,
      "drainMs" => policy["drainMs"] || @default_drain_ms,
      "readinessTimeoutMs" => policy["readinessTimeoutMs"] || @default_readiness_timeout_ms,
      "soakMs" => soak_ms,
      "soakProbeMs" => policy["soakProbeMs"] || @default_soak_probe_ms,
      "soakGraceMs" => policy["soakGraceMs"] || soak_ms + 60_000,
      "betweenMs" => policy["betweenMs"] || 0,
      "rollback" => policy["rollback"] || "reverse",
      "resume" => Map.get(policy, "resume", true),
      "minHealthy" => min_healthy
    }
  end

  def describe_rollout_result(result, replicas \\ nil) when is_map(result) do
    reps = replicas || length(result["upstreams"] || [])

    if reps <= 1 do
      nil
    else
      retired = length(result["retired"] || [])
      noun = if retired == 1, do: "copy", else: "copies"

      "Running #{reps} copies of this app. Replaced #{retired} old #{noun} one at a time. Each was told to finish its requests first."
    end
  end

  def soak_serving(probe, opts) do
    soak_ms = opts["soakMs"] || 0
    probe_ms = opts["soakProbeMs"] || @default_soak_probe_ms
    grace_ms = opts["soakGraceMs"] || soak_ms + 60_000
    is_cancelled = opts["isCancelled"] || fn -> false end
    started = System.monotonic_time(:millisecond)
    do_soak(probe, soak_ms, probe_ms, started + grace_ms, nil, is_cancelled)
  end

  defp do_soak(probe, soak_ms, probe_ms, deadline, healthy_since, is_cancelled) do
    now = System.monotonic_time(:millisecond)

    cond do
      is_cancelled.() ->
        {:error, "cancelled"}

      now > deadline ->
        {:error, "soak"}

      true ->
        ok =
          try do
            !!probe.()
          rescue
            _ -> false
          end

        if ok do
          hs = healthy_since || now

          if now - hs >= soak_ms do
            :ok
          else
            if probe_ms > 0, do: Process.sleep(min(probe_ms, max(1, soak_ms - (now - hs))))
            do_soak(probe, soak_ms, probe_ms, deadline, hs, is_cancelled)
          end
        else
          if probe_ms > 0, do: Process.sleep(min(probe_ms, max(1, deadline - now)))
          do_soak(probe, soak_ms, probe_ms, deadline, nil, is_cancelled)
        end
    end
  end

  def run_grow_then_shrink(provider, opts \\ %{}) do
    policy = resolve_rollout_policy(opts["policy"] || %{})
    current = opts["current"] || []
    primary_serving = opts["primaryServing"] == true
    is_cancelled = opts["isCancelled"] || fn -> false end

    if policy["soakMs"] > 0 and not is_function(provider[:is_serving], 1) do
      raise "soakMs requires provider.isServing"
    end

    resumed =
      if policy["resume"] and is_function(provider[:list], 0) and
           is_function(provider[:is_serving], 1) do
        listed = provider.list.()
        ids = Enum.map(listed, & &1["id"])

        if length(listed) == policy["replicas"] and Enum.all?(ids, &(is_binary(&1) and &1 != "")) and
             length(Enum.uniq(ids)) == length(ids) and
             Enum.all?(listed, &provider.is_serving.(&1)) do
          %{
            "status" => "completed",
            "created" => [],
            "upstreams" => listed,
            "retired" => [],
            "failures" => []
          }
        end
      end

    if resumed do
      resumed
    else
      target = max(0, policy["replicas"] - if(primary_serving, do: 1, else: 0))

      {created, joined, possibly_joined} =
        grow_copies(0, target, [], [], MapSet.new(), provider, policy, is_cancelled)

      if current != [] and
           length(joined) + if(primary_serving, do: 1, else: 0) < policy["minHealthy"] do
        rollback_grow!(
          created,
          possibly_joined,
          provider,
          policy,
          "capacity",
          "insufficient healthy replicas"
        )
      end

      {retired, failures} =
        Enum.reduce(current, {[], []}, fn old, {ret, fails} ->
          try do
            if is_function(provider[:leave], 1), do: provider.leave.(old)
            if is_function(provider[:drain], 2), do: provider.drain.(old, policy["drainMs"])
            if is_function(provider[:destroy], 1), do: provider.destroy.(old)
            {ret ++ [old], fails}
          rescue
            e -> {ret, fails ++ [%{"id" => old["id"], "error" => Exception.message(e)}]}
          end
        end)

      %{
        "status" => "completed",
        "created" => created,
        "upstreams" => joined,
        "retired" => retired,
        "failures" => failures
      }
    end
  end

  defp grow_copies(idx, target, created, joined, _pj, _provider, _policy, _is_cancelled)
       when idx >= target do
    {created, joined, MapSet.new()}
  end

  defp grow_copies(idx, target, created, joined, pj, provider, policy, is_cancelled) do
    if is_cancelled.() do
      rollback_grow!(created, pj, provider, policy, "cancelled", "Rollout cancelled")
    end

    try do
      inst = provider.create.(idx)
      created2 = created ++ [inst]
      provider.wait_ready.(inst, policy["readinessTimeoutMs"])
      pj2 = MapSet.put(pj, inst["id"])
      provider.join.(inst)

      if policy["soakMs"] > 0 do
        case soak_serving(
               fn -> provider.is_serving.(inst) end,
               Map.put(policy, "isCancelled", is_cancelled)
             ) do
          :ok -> :ok
          {:error, reason} -> raise "soak failed (#{reason})"
        end
      end

      grow_copies(
        idx + 1,
        target,
        created2,
        joined ++ [inst],
        pj2,
        provider,
        policy,
        is_cancelled
      )
    rescue
      e ->
        rollback_grow!(created, pj, provider, policy, "failed", Exception.message(e))
    end
  end

  defp rollback_grow!(created, pj, provider, policy, outcome, msg) do
    {rolled_back, rb_failures} =
      if policy["rollback"] == "reverse" do
        created
        |> Enum.reverse()
        |> Enum.reduce({[], []}, fn inst, {rb, fails} ->
          try do
            if MapSet.member?(pj, inst["id"]) and is_function(provider[:leave], 1),
              do: provider.leave.(inst)

            if is_function(provider[:destroy], 1), do: provider.destroy.(inst)
            {rb ++ [inst], fails}
          rescue
            e -> {rb, fails ++ [%{"id" => inst["id"], "error" => Exception.message(e)}]}
          end
        end)
      else
        {[], []}
      end

    raise RolloutAbortedError,
      message: msg,
      outcome: outcome,
      rolled_back: rolled_back,
      rollback_failures: rb_failures
  end

  def run_in_place(provider, opts \\ %{}) do
    policy = resolve_rollout_policy(opts["policy"] || %{})

    machines =
      opts["machines"] || if(is_function(provider[:list], 0), do: provider.list.(), else: [])

    probe = opts["probeServing"] || provider[:is_serving]
    apply_fn = opts["apply"] || provider[:replace]
    restore_fn = opts["restore"] || provider[:restore]
    is_cancelled = opts["isCancelled"] || fn -> false end

    ids = Enum.map(machines, & &1["id"])

    cond do
      machines == [] ->
        raise "runInPlace: no instances to roll"

      Enum.any?(ids, &(not is_binary(&1) or &1 == "")) or length(Enum.uniq(ids)) != length(ids) ->
        raise "runInPlace: missing or duplicate instance id in the target list"

      policy["soakMs"] > 0 and not is_function(probe, 1) ->
        raise "runInPlace: soakMs requires probeServing"

      length(machines) > 1 and not is_function(probe, 1) ->
        raise "runInPlace: probeServing is required with more than one instance"

      not is_function(apply_fn, 1) ->
        raise "runInPlace: nothing to apply"

      policy["rollback"] == "reverse" and not is_function(restore_fn, 1) ->
        raise "runInPlace: nothing to roll back with"

      true ->
        do_in_place(machines, machines, [], [], probe, apply_fn, restore_fn, policy, is_cancelled)
    end
  end

  defp do_in_place([], _all, _touched, applied, _probe, _apply, _restore, _policy, _cancel) do
    %{"status" => "completed", "applied" => applied, "failures" => []}
  end

  defp do_in_place(
         [m | rest],
         all,
         touched,
         applied,
         probe,
         apply_fn,
         restore_fn,
         policy,
         is_cancelled
       ) do
    if is_cancelled.() do
      rollback_in_place!(touched, restore_fn, policy, "cancelled", "Rollout cancelled")
    end

    if length(all) > 1 do
      others = Enum.reject(all, &(&1["id"] == m["id"]))
      serving = Enum.count(others, fn o -> probe.(o) end)
      req = min(policy["minHealthy"], length(all) - 1)

      if serving < req do
        rollback_in_place!(
          touched,
          restore_fn,
          policy,
          "capacity",
          "Capacity check failed before rolling #{m["id"]}"
        )
      end
    end

    touched2 = touched ++ [m]

    try do
      apply_fn.(m)

      if policy["soakMs"] > 0 do
        case soak_serving(fn -> probe.(m) end, Map.put(policy, "isCancelled", is_cancelled)) do
          :ok -> :ok
          {:error, r} -> raise "soak failed (#{r})"
        end
      end

      if rest != [] and policy["betweenMs"] > 0, do: Process.sleep(policy["betweenMs"])

      do_in_place(
        rest,
        all,
        touched2,
        applied ++ [m],
        probe,
        apply_fn,
        restore_fn,
        policy,
        is_cancelled
      )
    rescue
      e ->
        rollback_in_place!(touched2, restore_fn, policy, "failed", Exception.message(e))
    end
  end

  defp rollback_in_place!(touched, restore_fn, policy, outcome, msg) do
    {rolled, fails} =
      if policy["rollback"] == "reverse" do
        touched
        |> Enum.reverse()
        |> Enum.reduce({[], []}, fn m, {rb, fs} ->
          try do
            restore_fn.(m)
            {rb ++ [m], fs}
          rescue
            e -> {rb, fs ++ [%{"id" => m["id"], "error" => Exception.message(e)}]}
          end
        end)
      else
        {[], []}
      end

    raise RolloutAbortedError,
      message: msg,
      outcome: outcome,
      rolled_back: rolled,
      rollback_failures: fails
  end
end

defmodule Molecule.DeployRollout.Fly do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-deploy-rollout-fly`.
  """

  @app_re ~r/\A[a-z0-9][a-z0-9-]{0,62}\z/
  @machine_id_re ~r/\A[0-9a-f]{14}\z/

  def validate_app!(app) do
    if is_binary(app) and Regex.match?(@app_re, app),
      do: app,
      else: raise("A valid Fly app name is required")
  end

  def validate_machine_id!(id) do
    if is_binary(id) and Regex.match?(@machine_id_re, id),
      do: id,
      else: raise("unexpected machine id from flyctl")
  end

  def parse_fly_duration_ms(s) when is_binary(s) do
    if Regex.match?(~r/\A(?:[0-9]+(?:ms|s|m|h))+\z/, s) do
      Regex.scan(~r/([0-9]+)(ms|s|m|h)/, s)
      |> Enum.reduce(0, fn [_, num_s, unit], acc ->
        n = String.to_integer(num_s)

        mult =
          case unit do
            "ms" -> 1
            "s" -> 1_000
            "m" -> 60_000
            "h" -> 3_600_000
          end

        acc + n * mult
      end)
    else
      nil
    end
  end

  def parse_fly_duration_ms(_), do: nil

  def service_check_grace_ms(config) when is_map(config) do
    (config["services"] || [])
    |> Enum.flat_map(&(&1["checks"] || []))
    |> Enum.map(&parse_fly_duration_ms(&1["grace_period"]))
    |> Enum.reject(&is_nil/1)
    |> Enum.max(fn -> 0 end)
  end

  def service_check_grace_ms(_), do: 0

  def parse_fly_machine_list(json) when is_binary(json) do
    json |> Jason.decode!() |> parse_fly_machine_list()
  end

  def parse_fly_machine_list(list) when is_list(list) do
    Enum.map(list, fn m ->
      cfg = m["config"] || %{}

      image_ref =
        cond do
          is_binary(cfg["image"]) and cfg["image"] != "" ->
            cfg["image"]

          is_binary(m["image_ref"]) and m["image_ref"] != "" ->
            m["image_ref"]

          is_map(m["image_ref"]) ->
            ir = m["image_ref"]
            reg = ir["registry"]
            repo = ir["repository"]
            dig = ir["digest"]
            tag = ir["tag"]

            cond do
              is_binary(reg) and is_binary(repo) and is_binary(dig) and dig != "" ->
                "#{reg}/#{repo}@#{dig}"

              is_binary(reg) and is_binary(repo) and is_binary(tag) and tag != "" ->
                "#{reg}/#{repo}:#{tag}"

              true ->
                nil
            end

          true ->
            nil
        end

      %{
        "id" => m["id"],
        "state" => m["state"],
        "imageRef" => image_ref,
        "version" => m["instance_id"] || m["version"],
        "gracePeriodMs" => service_check_grace_ms(cfg)
      }
    end)
  end

  def assert_homogeneous_fly_machines(app, machines) do
    validate_app!(app)

    if machines == [] do
      raise "#{app} has no Machines"
    end

    Enum.each(machines, fn m ->
      validate_machine_id!(m["id"])

      if m["state"] != "started" do
        raise "#{app} Machine #{m["id"]} is not started (state: #{m["state"]})"
      end

      if is_nil(m["imageRef"]) do
        raise "#{app} Machine #{m["id"]} has no imageRef"
      end

      if is_nil(m["version"]) do
        raise "#{app} Machine #{m["id"]} has no version"
      end
    end)

    ids = Enum.map(machines, & &1["id"])

    if length(Enum.uniq(ids)) != length(ids) do
      raise "#{app} has duplicate Machine ids"
    end

    refs = machines |> Enum.map(& &1["imageRef"]) |> Enum.uniq()

    if length(refs) > 1 do
      raise "#{app} Machines are running MIXED builds (#{Enum.join(refs, ", ")})"
    end

    %{
      "ids" => ids,
      "imageRef" => hd(refs),
      "machineVersions" => Map.new(machines, &{&1["id"], &1["version"]})
    }
  end
end

defmodule Molecule.DeployRollout.Sandbox do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-deploy-rollout-sandbox`.
  """
  alias Molecule.CodeSandbox.Helpers

  @default_readiness_timeout_ms 120_000
  @default_readiness_poll_ms 2_000

  def default_readiness_timeout_ms, do: @default_readiness_timeout_ms
  def default_readiness_poll_ms, do: @default_readiness_poll_ms

  def sigterm_node_processes_command(drain_ms) do
    secs = max(1, ceil(drain_ms / 1000))

    "for p in /proc/[0-9]*/cmdline; do pid=${p#/proc/}; pid=${pid%/cmdline}; case \"$(tr '\\0' ' ' < \"$p\" 2>/dev/null)\" in *node*) kill -TERM \"$pid\" 2>/dev/null || true ;; esac; done; i=0; while [ \"$i\" -lt #{secs} ]; do sleep 1; i=$((i+1)); done; exit 0"
  end

  def probe_sandbox_readiness(instance, opts \\ []) do
    url = String.trim_trailing(instance["upstreamUrl"] || "", "/")
    timeout = opts[:timeout_ms] || 5_000
    plug_opt = Keyword.take(opts, [:plug])

    case Helpers.req_send(
           [
             method: :get,
             url: url <> "/health/ready",
             receive_timeout: timeout,
             decode_body: false
           ] ++ plug_opt
         ) do
      {:ok, resp} when resp.status in 200..299 ->
        true

      {:ok, resp} when resp.status in [404, 405] ->
        case Helpers.req_send(
               [method: :get, url: url <> "/health", receive_timeout: timeout, decode_body: false] ++
                 plug_opt
             ) do
          {:ok, r2} -> r2.status in 200..299
          _ -> false
        end

      _ ->
        false
    end
  end
end

defmodule Molecule.DeployTarget.S3 do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-deploy-target-s3`.
  """
  alias Molecule.CodeSandbox.Helpers

  @id_re ~r/\A[A-Za-z0-9_-]{1,128}\z/
  @mime_types %{
    ".html" => "text/html; charset=utf-8",
    ".htm" => "text/html; charset=utf-8",
    ".js" => "application/javascript; charset=utf-8",
    ".mjs" => "application/javascript; charset=utf-8",
    ".cjs" => "application/javascript; charset=utf-8",
    ".css" => "text/css; charset=utf-8",
    ".json" => "application/json; charset=utf-8",
    ".webmanifest" => "application/manifest+json; charset=utf-8",
    ".map" => "application/json; charset=utf-8",
    ".xml" => "application/xml; charset=utf-8",
    ".rss" => "application/rss+xml; charset=utf-8",
    ".atom" => "application/atom+xml; charset=utf-8",
    ".txt" => "text/plain; charset=utf-8",
    ".md" => "text/markdown; charset=utf-8",
    ".csv" => "text/csv; charset=utf-8",
    ".svg" => "image/svg+xml",
    ".png" => "image/png",
    ".jpg" => "image/jpeg",
    ".jpeg" => "image/jpeg",
    ".gif" => "image/gif",
    ".webp" => "image/webp",
    ".avif" => "image/avif",
    ".ico" => "image/x-icon",
    ".bmp" => "image/bmp",
    ".woff" => "font/woff",
    ".woff2" => "font/woff2",
    ".ttf" => "font/ttf",
    ".otf" => "font/otf",
    ".eot" => "application/vnd.ms-fontobject",
    ".wasm" => "application/wasm",
    ".mp3" => "audio/mpeg",
    ".wav" => "audio/wav",
    ".ogg" => "audio/ogg",
    ".mp4" => "video/mp4",
    ".webm" => "video/webm",
    ".pdf" => "application/pdf",
    ".zip" => "application/zip"
  }

  defmodule TargetError do
    defexception [:message, :code]
  end

  def name, do: "s3"
  def hosts, do: "static-files"

  def content_type_for(path, given \\ nil) do
    if is_binary(given) and String.trim(given) != "" do
      String.trim(given)
    else
      ext = path |> Path.extname() |> String.downcase()
      Map.get(@mime_types, ext, "application/octet-stream")
    end
  end

  def invalid_site_path(path) when not is_binary(path), do: "path must be a string"

  def invalid_site_path(path) do
    cond do
      not String.starts_with?(path, "/") ->
        "path must start with /"

      String.length(path) > 800 ->
        "path exceeds 800 characters"

      String.ends_with?(path, "/") ->
        "path must not end with /"

      String.contains?(path, "\\") ->
        "path must not contain backslashes"

      Regex.match?(~r/[\x00-\x1f\x7f]/, path) ->
        "path must not contain control characters"

      true ->
        segs = path |> String.trim_leading("/") |> String.split("/")

        if Enum.any?(segs, &(&1 in ["", ".", ".."])) do
          "path contains empty or dot segments"
        else
          nil
        end
    end
  end

  def deploy(opts, %{"siteId" => site_id, "releaseId" => release_id, "files" => files} = req) do
    if not is_binary(site_id) or not Regex.match?(@id_re, site_id) do
      raise TargetError, code: "invalid-request", message: "Invalid siteId: #{inspect(site_id)}"
    end

    if not is_binary(release_id) or not Regex.match?(@id_re, release_id) do
      raise TargetError,
        code: "invalid-request",
        message: "Invalid releaseId: #{inspect(release_id)}"
    end

    if not is_list(files) or files == [] do
      raise TargetError, code: "invalid-request", message: "files must be non-empty"
    end

    prefix = opts[:key_prefix] || "sites/"

    seen =
      Enum.reduce(files, MapSet.new(), fn f, acc ->
        p = f["path"]

        if reason = invalid_site_path(p) do
          raise TargetError,
            code: "invalid-request",
            message: "Invalid path #{inspect(p)}: #{reason}"
        end

        if MapSet.member?(acc, p) do
          raise TargetError, code: "invalid-request", message: "Duplicate file path: #{p}"
        end

        full_key = "#{prefix}#{site_id}/#{release_id}/files/#{String.trim_leading(p, "/")}"

        if byte_size(full_key) > 1024 do
          raise TargetError,
            code: "invalid-request",
            message: "S3 key exceeds 1024 bytes: #{full_key}"
        end

        MapSet.put(acc, p)
      end)

    if not MapSet.member?(seen, "/index.html") do
      raise TargetError, code: "invalid-request", message: "files must include /index.html"
    end

    s3 = opts[:s3_client] || raise("S3 client not configured")
    manifest_key = "#{prefix}#{site_id}/#{release_id}/manifest.json"

    if s3.head.(manifest_key) == :exists do
      raise TargetError, code: "release-exists", message: "The static release already exists"
    end

    {:ok, written_agent} = Agent.start_link(fn -> [] end)

    try do
      manifest_files =
        Enum.reduce(files, %{}, fn f, mf ->
          p = f["path"]
          body = f["body"] || ""
          ct = content_type_for(p, f["contentType"])
          key = "#{prefix}#{site_id}/#{release_id}/files/#{String.trim_leading(p, "/")}"
          etag = :crypto.hash(:sha256, body) |> Base.encode16(case: :lower) |> binary_part(0, 32)

          case s3.put.(key, body, ct, %{"IfNoneMatch" => "*"}) do
            :ok ->
              Agent.update(written_agent, &[key | &1])
              meta = %{"contentType" => ct, "size" => byte_size(body), "etag" => etag}
              Map.put(mf, p, meta)

            {:error, 412} ->
              raise TargetError,
                code: "release-exists",
                message: "The static release already exists"

            {:error, reason} ->
              raise to_string(reason)
          end
        end)

      manifest = %{
        "format" => "molecule-static-site/1",
        "siteId" => site_id,
        "releaseId" => release_id,
        "base" => req["base"],
        "files" => manifest_files
      }

      case s3.put.(manifest_key, Jason.encode!(manifest), "application/json; charset=utf-8", %{
             "IfNoneMatch" => "*"
           }) do
        :ok ->
          %{
            "siteId" => site_id,
            "releaseId" => release_id,
            "manifestKey" => manifest_key,
            "manifest" => manifest
          }

        {:error, 412} ->
          raise TargetError, code: "release-exists", message: "The static release already exists"

        {:error, reason} ->
          raise to_string(reason)
      end
    rescue
      e ->
        Enum.each(Agent.get(written_agent, & &1), fn k ->
          try do
            s3.delete.(k)
          rescue
            _ -> :ok
          end
        end)

        reraise e, __STACKTRACE__
    after
      Agent.stop(written_agent)
    end
  end
end

defmodule Molecule.Staging.DockerCompose do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-staging-docker-compose`.
  """
  @node_deployment_image "node:22.23.4-trixie-slim"
  @slug_re ~r/\A[a-z0-9][a-z0-9-]{0,62}\z/
  @image_re ~r/\A[a-zA-Z0-9][a-zA-Z0-9._:\/@-]*\z/
  @deb_pkg_re ~r/\A[a-z0-9][a-z0-9+.-]*\z/

  def name, do: "docker-compose"
  def node_deployment_image, do: @node_deployment_image

  def validate_slug!(slug) do
    if is_binary(slug) and Regex.match?(@slug_re, slug) do
      slug
    else
      raise "Unsafe staging environment slug: #{inspect(slug)}"
    end
  end

  def parse_compose_version(output) when is_binary(output) do
    case Regex.run(~r/v?(\d+)\.(\d+)\.(\d+)/, output) do
      [_, maj, min, pat] ->
        {String.to_integer(maj), String.to_integer(min), String.to_integer(pat)}

      _ ->
        nil
    end
  end

  def compose_version_sufficient?(output) do
    case parse_compose_version(output) do
      {maj, min, _} -> maj > 2 or (maj == 2 and min >= 24)
      nil -> false
    end
  end

  def fallback_port(base, slug, range \\ 100) when is_integer(base) and is_binary(slug) do
    hash =
      slug
      |> String.to_charlist()
      |> Enum.reduce(0x811C9DC5, fn ch, h ->
        Bitwise.band(Bitwise.bxor(h, ch) * 0x01000193, 0xFFFFFFFF)
      end)

    base + rem(hash, range)
  end

  def generate_nginx_conf do
    """
    server {
      listen 80;
      root /usr/share/nginx/html;
      index index.html;

      location ~ ^/(assets|_app/immutable)/ {
        add_header Cache-Control "public, max-age=31536000, immutable";
        try_files $uri =404;
      }

      location / {
        add_header Cache-Control "no-cache";
        try_files $uri $uri/ /index.html;
      }
    }
    """
  end

  def generate_api_deployment_artifacts(opts \\ %{}) do
    node_image = opts["nodeImage"] || @node_deployment_image
    port = opts["port"] || 4000
    pkgs = opts["systemPackages"] || []
    runtime_paths = opts["runtimePaths"] || ["dist"]
    build_cmd = opts["buildCommand"] || ["npm", "run", "build"]
    runtime_cmd = opts["runtimeCommand"] || ["node", "dist/index.js"]

    if not Regex.match?(@image_re, node_image), do: raise("Invalid nodeImage: #{node_image}")
    if not (is_integer(port) and port in 1..65_535), do: raise("Invalid port: #{inspect(port)}")

    Enum.each(pkgs, fn p ->
      if not Regex.match?(@deb_pkg_re, p), do: raise("Invalid Debian package name: #{p}")
    end)

    if runtime_paths == [] or
         Enum.any?(runtime_paths, fn p ->
           p == "." or String.contains?(p, "..") or String.starts_with?(p, "/")
         end) do
      raise "Invalid runtimePaths"
    end

    copy_lines =
      Enum.map_join(runtime_paths, "\n", fn p ->
        "COPY --from=build --chown=node:node /app/#{p} ./#{p}"
      end)

    dockerfile = """
    FROM #{node_image} AS build
    WORKDIR /app
    RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 make g++ #{Enum.join(pkgs, " ")} && rm -rf /var/lib/apt/lists/*
    COPY package*.json ./
    RUN npm ci --include=dev --ignore-scripts=false --no-audit --no-fund
    COPY . .
    RUN #{Enum.join(build_cmd, " ")}
    RUN npm prune --omit=dev --ignore-scripts

    FROM #{node_image} AS runtime
    WORKDIR /app
    COPY --from=build --chown=node:node /app/package.json ./package.json
    COPY --from=build --chown=node:node /app/node_modules ./node_modules
    #{copy_lines}
    USER node
    EXPOSE #{port}
    CMD #{Jason.encode!(runtime_cmd)}
    """

    %{
      "Dockerfile" => dockerfile,
      ".molecule/deploy/build.sh" => "#!/usr/bin/env sh\nset -eu\n#{Enum.join(build_cmd, " ")}\n",
      ".dockerignore" => "node_modules\n.git\n.env\n"
    }
  end
end

defmodule Molecule.Testing do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-testing`.
  Provides test fixtures, async wait/deferred/spy/expect helpers, and in-memory mocks
  for Cache, Database, Email, Logger, and Queue.
  """

  def create_user_fixture(overrides \\ %{}) do
    id = Ecto.UUID.generate()

    Map.merge(
      %{
        "id" => id,
        "email" => "user-#{String.slice(id, 0, 8)}@test.molecule.dev",
        "name" => "Test User",
        "createdAt" => DateTime.utc_now() |> DateTime.to_iso8601()
      },
      overrides
    )
  end

  def create_device_fixture(overrides \\ %{}) do
    Map.merge(
      %{"id" => Ecto.UUID.generate(), "platform" => "web", "name" => "Test Browser"},
      overrides
    )
  end

  def create_session_fixture(overrides \\ %{}) do
    expires = DateTime.utc_now() |> DateTime.add(7 * 86_400, :second) |> DateTime.to_iso8601()

    Map.merge(
      %{
        "id" => Ecto.UUID.generate(),
        "token" => "test_token_" <> random_string(16),
        "expiresAt" => expires
      },
      overrides
    )
  end

  def create_many(factory, count)
      when is_function(factory, 1) and is_integer(count) and count >= 0 do
    for i <- 0..(count - 1)//1, do: factory.(i)
  end

  def create_many(factory, count)
      when is_function(factory, 0) and is_integer(count) and count >= 0 do
    for _ <- 1..count//1, do: factory.()
  end

  def random_string(len \\ 10) do
    chars = ~c"abcdefghijklmnopqrstuvwxyz0123456789"
    for _ <- 1..len//1, into: "", do: <<Enum.random(chars)>>
  end

  def random_email, do: "#{random_string(8)}@test.molecule.dev"
  def random_uuid, do: Ecto.UUID.generate()

  def wait(ms) when is_integer(ms) and ms >= 0, do: Process.sleep(ms)

  def wait_for(cond_fn, opts \\ []) do
    timeout = opts[:timeout] || 5_000
    interval = opts[:interval] || 100
    deadline = System.monotonic_time(:millisecond) + timeout
    do_wait_for(cond_fn, interval, deadline, timeout)
  end

  defp do_wait_for(cond_fn, interval, deadline, timeout) do
    if cond_fn.() do
      :ok
    else
      if System.monotonic_time(:millisecond) >= deadline do
        if cond_fn.(), do: :ok, else: raise("waitFor timed out after #{timeout}ms")
      else
        Process.sleep(interval)
        do_wait_for(cond_fn, interval, deadline, timeout)
      end
    end
  end

  def expect_throws(fun, expected_mod \\ nil) do
    try do
      fun.()
    rescue
      e ->
        if expected_mod && e.__struct__ != expected_mod do
          raise "Expected error of type #{inspect(expected_mod)}, got #{inspect(e.__struct__)}"
        end

        e
    else
      _ -> raise "Expected function to throw"
    end
  end

  def create_spy(impl \\ nil) do
    {:ok, agent} = Agent.start_link(fn -> [] end)

    %{
      call: fn args ->
        Agent.update(agent, &(&1 ++ [args]))
        if is_function(impl, 1), do: impl.(args), else: nil
      end,
      calls: fn -> Agent.get(agent, & &1) end,
      reset: fn -> Agent.update(agent, fn _ -> [] end) end,
      stop: fn -> if Process.alive?(agent), do: Agent.stop(agent) end
    }
  end

  def create_mock_cache do
    {:ok, agent} = Agent.start_link(fn -> %{store: %{}, tags: %{}} end)

    %{
      get: fn k -> Agent.get(agent, &Map.get(&1.store, k)) end,
      set: fn k, v, opts ->
        tags = (opts || [])[:tags] || []

        Agent.update(agent, fn s ->
          t =
            Enum.reduce(tags, s.tags, fn tag, acc ->
              Map.update(acc, tag, MapSet.new([k]), &MapSet.put(&1, k))
            end)

          %{s | store: Map.put(s.store, k, v), tags: t}
        end)

        :ok
      end,
      delete: fn k ->
        Agent.get_and_update(agent, fn s ->
          existed = Map.has_key?(s.store, k)
          {existed, %{s | store: Map.delete(s.store, k)}}
        end)
      end,
      invalidate_tag: fn tag ->
        Agent.update(agent, fn s ->
          keys = Map.get(s.tags, tag, MapSet.new())
          %{s | store: Map.drop(s.store, MapSet.to_list(keys)), tags: Map.delete(s.tags, tag)}
        end)

        :ok
      end,
      clear: fn -> Agent.update(agent, fn _ -> %{store: %{}, tags: %{}} end) end,
      reset: fn -> Agent.update(agent, fn _ -> %{store: %{}, tags: %{}} end) end,
      stop: fn -> if Process.alive?(agent), do: Agent.stop(agent) end
    }
  end

  def create_mock_database do
    {:ok, agent} =
      Agent.start_link(fn ->
        %{queries: [], default: %{"rows" => [], "rowCount" => 0}, once: []}
      end)

    %{
      query: fn sql, params ->
        Agent.get_and_update(agent, fn s ->
          s = %{s | queries: s.queries ++ [%{"text" => sql, "values" => params}]}

          case s.once do
            [h | t] -> {h, %{s | once: t}}
            [] -> {s.default, s}
          end
        end)
      end,
      set_query_result: fn res -> Agent.update(agent, &%{&1 | default: res}) end,
      set_query_result_once: fn res -> Agent.update(agent, &%{&1 | once: &1.once ++ [res]}) end,
      queries: fn -> Agent.get(agent, & &1.queries) end,
      stats: fn -> %{"total" => 1, "idle" => 1, "waiting" => 0} end,
      reset: fn ->
        Agent.update(agent, fn _ ->
          %{queries: [], default: %{"rows" => [], "rowCount" => 0}, once: []}
        end)
      end,
      stop: fn -> if Process.alive?(agent), do: Agent.stop(agent) end
    }
  end

  def create_mock_email do
    {:ok, agent} = Agent.start_link(fn -> %{sent: [], fail_next: nil} end)

    %{
      send: fn msg ->
        case Agent.get_and_update(agent, fn s -> {s.fail_next, %{s | fail_next: nil}} end) do
          nil ->
            id = "mock-" <> Ecto.UUID.generate()
            Agent.update(agent, &%{&1 | sent: &1.sent ++ [Map.put(msg, "messageId", id)]})
            %{"messageId" => id}

          err ->
            raise err
        end
      end,
      fail_next: fn err -> Agent.update(agent, &%{&1 | fail_next: err}) end,
      sent_messages: fn -> Agent.get(agent, & &1.sent) end,
      reset: fn -> Agent.update(agent, fn _ -> %{sent: [], fail_next: nil} end) end,
      stop: fn -> if Process.alive?(agent), do: Agent.stop(agent) end
    }
  end

  def create_mock_logger do
    {:ok, agent} = Agent.start_link(fn -> [] end)

    log_fn = fn level, msg ->
      Agent.update(agent, &(&1 ++ [%{"level" => level, "message" => msg}]))
    end

    %{
      trace: &log_fn.("trace", &1),
      debug: &log_fn.("debug", &1),
      info: &log_fn.("info", &1),
      warn: &log_fn.("warn", &1),
      error: &log_fn.("error", &1),
      get_level: fn -> "trace" end,
      logs: fn -> Agent.get(agent, & &1) end,
      get_logs_by_level: fn lvl ->
        Agent.get(agent, fn l -> Enum.filter(l, &(&1["level"] == lvl)) end)
      end,
      reset: fn -> Agent.update(agent, fn _ -> [] end) end,
      stop: fn -> if Process.alive?(agent), do: Agent.stop(agent) end
    }
  end
end

defmodule Molecule.MockServer do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-mock-server`.
  Implements Mulberry32 deterministic PRNG, route compilation & static-first matching,
  state control, and directory fixture serving.
  """
  @fixture_now "2026-04-01T12:00:00Z"
  @max_mock_delay_ms 60_000
  @valid_states ~w(success empty error unauthorized)

  def fixture_now, do: @fixture_now
  def max_mock_delay_ms, do: @max_mock_delay_ms

  def seed_from_path(app_type, path) when is_binary(app_type) and is_binary(path) do
    str = "#{app_type}:#{path}"

    str
    |> String.to_charlist()
    |> Enum.reduce(0, fn ch, h ->
      next = (Bitwise.bsl(h, 5) - h + ch) |> to_int32()
      next
    end)
    |> Bitwise.band(0xFFFFFFFF)
  end

  defp to_int32(n) do
    masked = Bitwise.band(n, 0xFFFFFFFF)
    if masked >= 0x80000000, do: masked - 0x100000000, else: masked
  end

  def mulberry32_next(seed) do
    a = Bitwise.band(seed + 0x6D2B79F5, 0xFFFFFFFF)
    t = imul(Bitwise.bxor(a, Bitwise.bsr(a, 15)), Bitwise.bor(1, a))

    t =
      Bitwise.band(
        Bitwise.bxor(t, t + imul(Bitwise.bxor(t, Bitwise.bsr(t, 7)), Bitwise.bor(61, t))),
        0xFFFFFFFF
      )

    val = Bitwise.band(Bitwise.bxor(t, Bitwise.bsr(t, 14)), 0xFFFFFFFF) / 4_294_967_296.0
    {val, a}
  end

  defp imul(a, b) do
    Bitwise.band(to_int32(a) * to_int32(b), 0xFFFFFFFF)
  end

  def parse_state(nil), do: %{"state" => "success"}
  def parse_state(s) when s in @valid_states, do: %{"state" => s}
  def parse_state(_), do: %{"state" => "success"}

  def to_api_path(path) when is_binary(path) do
    clean = if String.starts_with?(path, "/"), do: path, else: "/" <> path
    if String.starts_with?(clean, "/api"), do: clean, else: "/api" <> clean
  end

  def compile_route_path(pattern) when is_binary(pattern) do
    trimmed = pattern |> String.trim_trailing("/") |> then(&if(&1 == "", do: "/", else: &1))
    segs = String.split(trimmed, "/", trim: true)

    {regex_parts, param_names, param_count} =
      Enum.reduce(segs, {[], [], 0}, fn seg, {parts, names, cnt} ->
        cond do
          String.starts_with?(seg, ":") ->
            name = String.trim_leading(seg, ":")
            {parts ++ ["([^/]+)"], names ++ [name], cnt + 1}

          String.starts_with?(seg, "*") ->
            name =
              case String.trim_leading(seg, "*") do
                "" -> "wildcard"
                n -> n
              end

            {parts ++ ["(.*)"], names ++ [name], cnt + 1}

          true ->
            {parts ++ [Regex.escape(seg)], names, cnt}
        end
      end)

    regex = Regex.compile!("^/" <> Enum.join(regex_parts, "/") <> "/?$", "i")
    %{pattern: pattern, regex: regex, param_names: param_names, param_count: param_count}
  end

  def compile_fixture_routes(routes) when is_list(routes) do
    routes
    |> Enum.with_index()
    |> Enum.map(fn {r, idx} ->
      compiled = compile_route_path(r["path"] || r[:path])

      Map.merge(compiled, %{
        route: r,
        index: idx,
        method: String.upcase(r["method"] || r[:method] || "GET")
      })
    end)
    |> Enum.sort_by(fn c -> {c.param_count, c.index} end)
  end

  def match_fixture_route(compiled_routes, method, path) do
    up = String.upcase(method)

    Enum.find_value(compiled_routes, fn c ->
      if c.method == up or c.method == "ALL" do
        case Regex.run(c.regex, path) do
          [_ | captures] ->
            params =
              Enum.zip(c.param_names, captures)
              |> Map.new(fn {k, v} ->
                decoded =
                  try do
                    URI.decode(v)
                  rescue
                    _ -> v
                  end

                {k, decoded}
              end)

            %{route: c.route, params: params}

          nil ->
            nil
        end
      end
    end)
  end

  def fixture_response(method, state, body \\ %{}) do
    up = String.upcase(method)

    case state do
      "unauthorized" ->
        {401, %{"error" => "Unauthorized"}}

      "error" ->
        {500, %{"error" => "Internal Server Error"}}

      "empty" ->
        {200, if(is_list(body), do: [], else: %{})}

      _ ->
        case up do
          "POST" -> {201, body}
          "DELETE" -> {204, nil}
          _ -> {200, body}
        end
    end
  end

  def unmatched_fixture_response(method) do
    case String.upcase(method) do
      "GET" -> {200, []}
      "DELETE" -> {204, nil}
      _ -> {200, %{}}
    end
  end
end
