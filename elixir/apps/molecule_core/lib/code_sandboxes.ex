defmodule Molecule.CodeSandbox.Helpers do
  @moduledoc false

  def shell_quote(s) when is_binary(s), do: "'" <> String.replace(s, "'", "'\\''") <> "'"

  def valid_env_name?(name) when is_binary(name),
    do: Regex.match?(~r/\A[A-Za-z_][A-Za-z0-9_]*\z/, name)

  def valid_env_name?(_), do: false

  def parse_ls_la(output) when is_binary(output) do
    output
    |> String.split("\n", trim: true)
    |> Enum.reject(&String.starts_with?(&1, "total "))
    |> Enum.flat_map(fn line ->
      case Regex.run(
             ~r/^([dl\-])[rwxstST\-]{9}\+?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d+)\s+(.+)$/,
             line
           ) do
        [_, kind, size_s, mtime_s, rest] ->
          {name, symlink_target} =
            if kind == "l" do
              case String.split(rest, " -> ", parts: 2) do
                [n, target] -> {n, target}
                _ -> {rest, nil}
              end
            else
              {rest, nil}
            end

          if name in [".", ".."] do
            []
          else
            type =
              case kind do
                "d" -> "directory"
                "l" -> "symlink"
                _ -> "file"
              end

            entry =
              %{
                "name" => name,
                "type" => type,
                "modifiedAt" =>
                  DateTime.from_unix!(String.to_integer(mtime_s)) |> DateTime.to_iso8601()
              }
              |> then(
                &if(type != "directory",
                  do: Map.put(&1, "size", String.to_integer(size_s)),
                  else: &1
                )
              )
              |> then(
                &if(symlink_target, do: Map.put(&1, "symlinkTarget", symlink_target), else: &1)
              )

            [entry]
          end

        _ ->
          []
      end
    end)
  end

  def demux_docker_frames(bin) when is_binary(bin) do
    demux_loop(bin, [], [])
  end

  defp demux_loop(<<stream, 0, 0, 0, size::unsigned-big-32, rest::binary>>, out, err)
       when byte_size(rest) >= size and size <= 52_428_800 do
    <<chunk::binary-size(size), tail::binary>> = rest

    if stream == 2 do
      demux_loop(tail, out, [chunk | err])
    else
      demux_loop(tail, [chunk | out], err)
    end
  end

  defp demux_loop(<<>>, out, err) do
    {out |> Enum.reverse() |> IO.iodata_to_binary(),
     err |> Enum.reverse() |> IO.iodata_to_binary()}
  end

  defp demux_loop(raw, out, err) do
    {[raw | out] |> Enum.reverse() |> IO.iodata_to_binary(),
     err |> Enum.reverse() |> IO.iodata_to_binary()}
  end

  def req_send(args) do
    try do
      {:ok, Req.request!(Molecule.Services.connection(args))}
    rescue
      e -> {:error, Exception.message(e)}
    end
  end

  def check_ndjson_stream!(body, op) when is_binary(body) do
    body
    |> String.split("\n", trim: true)
    |> Enum.each(fn line ->
      case Jason.decode(line) do
        {:ok, %{"errorDetail" => %{"message" => m}}} when is_binary(m) and m != "" ->
          raise "Docker #{op} failed: #{m}"

        {:ok, %{"error" => m}} when is_binary(m) and m != "" ->
          raise "Docker #{op} failed: #{m}"

        _ ->
          :ok
      end
    end)

    :ok
  end
end

defmodule Molecule.CodeSandbox.Docker do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-code-sandbox-docker`.
  Speaks Docker Engine API `/v1.44` over Unix socket or TCP/HTTP (injectable `:plug` for contract tests).
  """
  alias Molecule.CodeSandbox.Helpers

  @api_prefix "/v1.44"
  @container_id_re ~r/\A[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\z/
  @template_id_re ~r/\A[A-Za-z0-9_][A-Za-z0-9._-]{0,110}\z/
  @capture_path_re ~r/\A\/[^\0'"`$\\\n]*\z/

  defmodule ApiError do
    defexception [:message, :status]
  end

  def name, do: "docker"
  def hosting_capabilities, do: %{"longLived" => true, "routable" => true}

  def resolve_endpoint(opts \\ []) do
    node_env = opts[:node_env] || System.get_env("NODE_ENV")

    allow_plain =
      (opts[:allow_plain_tcp] || System.get_env("MOL_DOCKER_ALLOW_PLAIN_TCP")) in [
        true,
        "1",
        "true"
      ]

    docker_host = opts[:docker_host] || System.get_env("DOCKER_HOST")

    cond do
      opts[:host] || opts[:port] ->
        {:tcp, "http://#{opts[:host] || "127.0.0.1"}:#{opts[:port] || 2375}"}

      opts[:socket_path] ->
        {:unix, opts[:socket_path]}

      is_binary(docker_host) and docker_host != "" ->
        cond do
          String.starts_with?(docker_host, "unix://") ->
            {:unix, String.trim_leading(docker_host, "unix://")}

          String.starts_with?(docker_host, "tcp://") or
              String.starts_with?(docker_host, "http://") ->
            if node_env == "production" and not allow_plain do
              raise "DOCKER_HOST selects a plain-TCP (unencrypted, unauthenticated) Docker endpoint and NODE_ENV=production — refusing. Set MOL_DOCKER_ALLOW_PLAIN_TCP=1 to explicitly accept the risk, or point the provider at a unix socket / TLS-terminating proxy."
            end

            url = String.replace_prefix(docker_host, "tcp://", "http://")
            {:tcp, String.trim_trailing(url, "/")}

          true ->
            {:tcp, String.trim_trailing(docker_host, "/")}
        end

      true ->
        {:unix, System.get_env("DOCKER_SOCKET_PATH") || "/var/run/docker.sock"}
    end
  end

  def validate_container_id!(id) when is_binary(id) do
    if Regex.match?(@container_id_re, id) do
      id
    else
      raise "Invalid sandbox container id: #{Jason.encode!(id)}"
    end
  end

  def validate_container_id!(id), do: raise("Invalid sandbox container id: #{Jason.encode!(id)}")

  def validate_template_id!(id) when is_binary(id) do
    if Regex.match?(@template_id_re, id),
      do: id,
      else: raise("Invalid template id: #{Jason.encode!(id)}")
  end

  def validate_sandbox_path!(path) when is_binary(path) do
    segs = String.split(path, "/")

    if not String.starts_with?(path, "/") or String.contains?(path, "\0") or ".." in segs do
      raise ~s|Invalid sandbox path #{Jason.encode!(path)}: must be absolute and free of ".." segments|
    end

    path
  end

  def validate_capture_path!(path) when is_binary(path) do
    segs = String.split(path, "/")

    if not Regex.match?(@capture_path_re, path) or ".." in segs do
      raise "Invalid capture path: #{Jason.encode!(path)}"
    end

    path
  end

  def validate_publish_ports!(ports) do
    ports
    |> Enum.map(fn p ->
      if is_integer(p) and p >= 1 and p <= 65_535 do
        p
      else
        raise "Invalid publish port #{inspect(p)}: must be an integer in 1-65535"
      end
    end)
    |> Enum.uniq()
  end

  def validate_publish_host_ip!(ip, opts \\ []) do
    if not is_binary(ip) or :inet.parse_address(String.to_charlist(ip)) |> elem(0) != :ok do
      raise "DOCKER_PUBLISH_HOST_IP/publishHostIp must be an IP address (got #{Jason.encode!(ip)}); refusing to bind."
    end

    node_env = opts[:node_env] || System.get_env("NODE_ENV")

    allow_pub =
      (opts[:allow_public_binds] || System.get_env("MOL_DOCKER_ALLOW_PUBLIC_BINDS")) in [
        true,
        "1",
        "true"
      ]

    if node_env == "production" and ip in ["0.0.0.0", "::"] and not allow_pub do
      raise "Refusing public bind #{ip} in production without MOL_DOCKER_ALLOW_PUBLIC_BINDS=1."
    end

    ip
  end

  def build_create_payload(opts, config) do
    prefix = opts[:label_prefix] || "molecule-sandbox"
    network = opts[:network] || System.get_env("SANDBOX_DOCKER_NETWORK") || "molecule-sandbox"
    node_env = opts[:node_env] || System.get_env("NODE_ENV")

    if network == "bridge" and node_env == "production" do
      raise ~s|Sandbox network "bridge" is forbidden in production — use an isolated bridge network with ICC disabled.|
    end

    publish_ip =
      validate_publish_host_ip!(
        opts[:publish_host_ip] || System.get_env("DOCKER_PUBLISH_HOST_IP") || "127.0.0.1",
        opts
      )

    ports =
      validate_publish_ports!(config["publishPorts"] || opts[:publish_ports] || [4000, 5173])

    resources = config["resources"] || %{}
    cpu = resources["cpu"] || opts[:default_cpu] || 1
    mem_mb = resources["memoryMB"] || opts[:default_memory_mb] || 1024
    mem_bytes = trunc(mem_mb * 1_048_576)
    pids_limit = resources["pidsLimit"] || 512

    base_labels = %{
      "#{prefix}.projectId" => config["projectId"],
      "#{prefix}.managed" => "true"
    }

    base_labels =
      if config["volumeName"],
        do: Map.put(base_labels, "#{prefix}.volumeName", config["volumeName"]),
        else: base_labels

    labels = Map.merge(config["labels"] || %{}, base_labels)

    port_bindings =
      Map.new(ports, fn p -> {"#{p}/tcp", [%{"HostIp" => publish_ip, "HostPort" => ""}]} end)

    exposed_ports = Map.new(ports, fn p -> {"#{p}/tcp", %{}} end)

    host_config =
      %{
        "NanoCpus" => trunc(cpu * 1_000_000_000),
        "Memory" => mem_bytes,
        "MemorySwap" => mem_bytes * 2,
        "Init" => true,
        "PidsLimit" => pids_limit,
        "SecurityOpt" => ["no-new-privileges"],
        "CapDrop" => ["ALL"],
        "CapAdd" => ["CHOWN", "SETGID", "SETUID"],
        "PortBindings" => port_bindings,
        "Tmpfs" => %{"/tmp" => "rw,noexec,nosuid,size=256m"},
        "ReadonlyPaths" => [
          "/proc/asound",
          "/proc/bus",
          "/proc/fs",
          "/proc/irq",
          "/proc/sys",
          "/proc/sysrq-trigger"
        ],
        "MaskedPaths" => [
          "/proc/kcore",
          "/proc/keys",
          "/proc/latency_stats",
          "/proc/sched_debug",
          "/proc/timer_list",
          "/proc/timer_stats",
          "/proc/self/environ",
          "/proc/1/environ"
        ],
        "NetworkMode" => network,
        "ExtraHosts" => ["host.docker.internal:host-gateway"]
      }
      |> then(
        &if(config["volumeName"],
          do: Map.put(&1, "Binds", ["#{config["volumeName"]}:/workspace"]),
          else: &1
        )
      )
      |> then(fn hc ->
        rp = config["restartPolicy"]
        if rp not in [nil, "no"], do: Map.put(hc, "RestartPolicy", %{"Name" => rp}), else: hc
      end)

    image =
      if config["templateId"] do
        repo = opts[:template_repository] || "molecule-sandbox-template"
        "#{repo}:#{config["templateId"]}"
      else
        config["image"] || opts[:base_image] || "node:22-slim"
      end

    env_list =
      Enum.map(config["env"] || %{}, fn {k, v} -> "#{k}=#{v}" end)

    %{
      "Image" => image,
      "Labels" => labels,
      "Env" => env_list,
      "ExposedPorts" => exposed_ports,
      "HostConfig" => host_config
    }
    |> then(&if(is_list(config["command"]), do: Map.put(&1, "Cmd", config["command"]), else: &1))
  end

  def create(opts, config) do
    if tpl_id = config["templateId"] do
      if get_template(opts, tpl_id) == nil do
        raise ~s|Cannot create a sandbox from template "#{tpl_id}": it does not exist. Commit it first, or fetch it from the shared template store.|
      end
    end

    ensure_network!(opts)
    payload = build_create_payload(opts, config)
    created = api_json!(opts, :post, "/containers/create", payload)
    id = created["Id"]
    api_raw!(opts, :post, "/containers/#{id}/start", nil)
    describe(opts, id)
  end

  def get(opts, id) do
    try do
      validate_container_id!(id)
      describe(opts, id)
    rescue
      _ -> nil
    end
  end

  def describe(opts, id) do
    validate_container_id!(id)

    case api_json(opts, :get, "/containers/#{id}/json", nil) do
      {:ok, info} ->
        running = get_in(info, ["State", "Running"]) == true
        started = get_in(info, ["State", "StartedAt"])
        started_at = if started in [nil, "", "0001-01-01T00:00:00Z"], do: nil, else: started
        adv_host = opts[:advertised_host] || "127.0.0.1"

        ports =
          (get_in(info, ["NetworkSettings", "Ports"]) || %{})
          |> Enum.flat_map(fn {key, bindings} ->
            cport = key |> String.split("/") |> List.first() |> String.to_integer()

            Enum.map(bindings || [], fn b ->
              host = if b["HostIp"] in [nil, "", "0.0.0.0", "::"], do: adv_host, else: b["HostIp"]

              %{
                "containerPort" => cport,
                "host" => host,
                "hostPort" => String.to_integer(b["HostPort"])
              }
            end)
          end)

        labels = get_in(info, ["Config", "Labels"]) || %{}
        prefix = opts[:label_prefix] || "molecule-sandbox"

        vol =
          labels["#{prefix}.volumeName"] ||
            Enum.find_value(info["Mounts"] || [], fn m ->
              if m["Type"] == "volume", do: m["Name"]
            end)

        %{
          "id" => info["Id"] || id,
          "status" => if(running, do: "running", else: "stopped"),
          "startedAt" => started_at,
          "ports" => ports,
          "labels" => labels,
          "volumeName" => vol
        }

      {:error, 404} ->
        nil

      {:error, err} ->
        raise err
    end
  end

  def list(opts, _user_id \\ nil) do
    prefix = opts[:label_prefix] || "molecule-sandbox"
    filters = URI.encode_www_form(Jason.encode!(%{"label" => ["#{prefix}.managed=true"]}))
    rows = api_json!(opts, :get, "/containers/json?all=true&filters=#{filters}", nil)

    Enum.map(rows, fn row ->
      %{
        "id" => row["Id"],
        "status" => if(row["State"] == "running", do: "running", else: "stopped"),
        "labels" => row["Labels"] || %{}
      }
    end)
  end

  def destroy(opts, id) do
    prefix = opts[:label_prefix] || "molecule-sandbox"

    vol =
      case describe(opts, id) do
        %{"volumeName" => v} -> v
        _ -> nil
      end

    _ = api_raw(opts, :delete, "/containers/#{id}?force=true", nil)
    if vol && vol != "", do: _ = api_raw(opts, :delete, "/volumes/#{URI.encode(vol)}", nil)
    _ = prefix
    :ok
  end

  def exec(opts, id, command, exec_opts \\ %{}) do
    wrapped =
      if is_integer(exec_opts["timeout"]) and exec_opts["timeout"] > 0 do
        secs = ceil(exec_opts["timeout"] / 1000)
        "timeout #{secs} sh -c #{Helpers.shell_quote(command)}"
      else
        command
      end

    body = %{
      "Cmd" => ["sh", "-c", wrapped],
      "AttachStdout" => true,
      "AttachStderr" => true,
      "WorkingDir" => exec_opts["cwd"] || "/workspace",
      "Env" => Enum.map(exec_opts["env"] || %{}, fn {k, v} -> "#{k}=#{v}" end)
    }

    exec_created = api_json!(opts, :post, "/containers/#{id}/exec", body)
    exec_id = exec_created["Id"]

    raw_bytes =
      api_raw!(opts, :post, "/exec/#{exec_id}/start", %{"Detach" => false, "Tty" => false})

    {stdout, stderr} = Helpers.demux_docker_frames(raw_bytes)
    inspect_res = api_json!(opts, :get, "/exec/#{exec_id}/json", nil)
    exit_code = if is_integer(inspect_res["ExitCode"]), do: inspect_res["ExitCode"], else: -1
    %{"stdout" => stdout, "stderr" => stderr, "exitCode" => exit_code}
  end

  def set_resources(opts, id, resources) do
    if not is_nil(resources["diskMB"]) do
      raise "The Docker sandbox provider cannot cap a container or volume size portably — omit diskMB."
    end

    body =
      %{}
      |> then(
        &if(resources["cpu"],
          do: Map.put(&1, "NanoCpus", trunc(resources["cpu"] * 1_000_000_000)),
          else: &1
        )
      )
      |> then(fn m ->
        if resources["memoryMB"] do
          mem = trunc(resources["memoryMB"] * 1_048_576)
          m |> Map.put("Memory", mem) |> Map.put("MemorySwap", mem * 2)
        else
          m
        end
      end)
      |> then(
        &if(resources["pidsLimit"],
          do: Map.put(&1, "PidsLimit", resources["pidsLimit"]),
          else: &1
        )
      )

    if map_size(body) > 0 do
      api_json!(opts, :post, "/containers/#{id}/update", body)
    end

    :ok
  end

  def hibernate(opts, id) do
    cp_id = "mol-hibernate-" <> String.slice(id, 0, 12)

    case api_raw(opts, :post, "/containers/#{id}/checkpoints", %{
           "CheckpointID" => cp_id,
           "Exit" => true
         }) do
      {:ok, _} ->
        %{"processesPreserved" => true, "mechanism" => "checkpoint"}

      {:error, detail} ->
        _ = api_raw(opts, :post, "/containers/#{id}/stop", nil)
        %{"processesPreserved" => false, "mechanism" => "stop", "detail" => to_string(detail)}
    end
  end

  def create_volume(opts, name) do
    case api_raw(opts, :post, "/volumes/create", %{"Name" => name}) do
      {:ok, _} -> :ok
      {:error, 409} -> :ok
      {:error, err} -> raise err
    end
  end

  def remove_volume(opts, name) do
    _ = api_raw(opts, :delete, "/volumes/#{URI.encode(name)}", nil)
    :ok
  end

  def volume_exists?(opts, name) do
    match?({:ok, _}, api_json(opts, :get, "/volumes/#{URI.encode(name)}", nil))
  end

  def get_template(opts, id) do
    validate_template_id!(id)
    repo = opts[:template_repository] || "molecule-sandbox-template"
    ref = URI.encode("#{repo}:#{id}", &URI.char_unreserved?/1)

    case api_json(opts, :get, "/images/#{ref}/json", nil) do
      {:ok, info} -> %{"id" => id, "image" => "#{repo}:#{id}", "sizeBytes" => info["Size"]}
      {:error, 404} -> nil
      {:error, err} -> raise err
    end
  end

  def remove_template(opts, id) do
    validate_template_id!(id)
    repo = opts[:template_repository] || "molecule-sandbox-template"
    ref = "#{repo}:#{id}"
    containers = api_json!(opts, :get, "/containers/json?all=true", nil)

    if Enum.any?(containers, &(&1["Image"] == ref)) do
      raise ~s|Refusing to remove template "#{id}" (#{ref}): a sandbox is still backed by it.|
    end

    api_raw!(opts, :delete, "/images/#{URI.encode(ref, &URI.char_unreserved?/1)}", nil)
    :ok
  end

  defp ensure_network!(opts) do
    network = opts[:network] || System.get_env("SANDBOX_DOCKER_NETWORK") || "molecule-sandbox"

    case api_raw(opts, :post, "/networks/create", %{
           "Name" => network,
           "Driver" => "bridge",
           "CheckDuplicate" => true,
           "Options" => %{"com.docker.network.bridge.enable_icc" => "false"}
         }) do
      {:ok, _} -> :ok
      {:error, 409} -> :ok
      {:error, _} -> :ok
    end
  end

  defp api_raw(opts, method, path, body) do
    base =
      case resolve_endpoint(opts) do
        {:tcp, url} -> url
        {:unix, _sock} -> "http://localhost"
      end

    headers = if body != nil, do: [{"content-type", "application/json"}], else: []

    args =
      [
        method: method,
        url: base <> @api_prefix <> path,
        headers: headers,
        redirect: false,
        retry: false,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        {:ok, resp.body}

      {:ok, resp} when resp.status == 404 ->
        {:error, 404}

      {:ok, resp} when resp.status == 409 ->
        {:error, 409}

      {:ok, resp} ->
        msg =
          "Docker API #{String.upcase(to_string(method))} #{path}: #{resp.status} #{to_string(resp.body)}"

        {:error, %ApiError{message: msg, status: resp.status}}

      {:error, reason} ->
        {:error,
         %ApiError{
           message: "Docker API #{String.upcase(to_string(method))} #{path}: #{reason}",
           status: 0
         }}
    end
  end

  defp api_raw!(opts, method, path, body) do
    case api_raw(opts, method, path, body) do
      {:ok, data} ->
        data

      {:error, %ApiError{} = err} ->
        raise err

      {:error, status} ->
        raise ApiError, message: "Docker API #{method} #{path}: #{status}", status: status
    end
  end

  defp api_json(opts, method, path, body) do
    case api_raw(opts, method, path, body) do
      {:ok, raw} ->
        s = to_string(raw)
        {:ok, if(s == "", do: %{}, else: Jason.decode!(s))}

      err ->
        err
    end
  end

  defp api_json!(opts, method, path, body) do
    case api_json(opts, method, path, body) do
      {:ok, data} ->
        data

      {:error, %ApiError{} = err} ->
        raise err

      {:error, status} ->
        raise ApiError, message: "Docker API #{method} #{path}: #{status}", status: status
    end
  end
end

defmodule Molecule.CodeSandbox.E2B do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-code-sandbox-e2b`.
  Speaks E2B Control Plane REST API + envd files API.
  """
  alias Molecule.CodeSandbox.Helpers

  @default_base_url "https://api.e2b.app"
  @non_public_ipv4_cidrs [
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/4",
    "240.0.0.0/4"
  ]

  def name, do: "e2b"
  def hosting_capabilities, do: %{"longLived" => false, "routable" => false}
  def non_public_ipv4_cidrs, do: @non_public_ipv4_cidrs

  def bare_snapshot_name(name) when is_binary(name) do
    name
    |> String.split("/")
    |> List.last()
    |> String.split(":")
    |> List.first()
  end

  def classify_egress_probe(%{
        allowed: allowed,
        denied_domain: denied_domain,
        denied_ip: denied_ip,
        policy_applied: applied
      }) do
    http_ok? = fn s -> is_binary(s) and Regex.match?(~r/^[1-5]\d\d$/, String.trim(s)) end
    blocked? = fn s -> s in [nil, ""] or Regex.match?(~r/^0+$/, String.trim(to_string(s))) end

    cond do
      http_ok?.(denied_domain) or http_ok?.(denied_ip) -> "open"
      not applied -> "inconclusive"
      not http_ok?.(allowed) -> "inconclusive"
      blocked?.(denied_domain) and blocked?.(denied_ip) -> "filtered"
      true -> "inconclusive"
    end
  end

  def preview_url(id, port \\ 5173, domain \\ "e2b.app") do
    "https://#{port}-#{id}.#{domain}"
  end

  def create(opts, config) do
    api_key = require_api_key!(opts)

    if config["volumeName"] && config["volumeMountPath"] in [nil, ""] do
      raise ~s|E2B requires a volumeMountPath alongside volumeName ("#{config["volumeName"]}"): a volume mounted at the workspace root would shadow the template's node_modules|
    end

    timeout_sec = div(config["timeoutMs"] || opts[:default_timeout_ms] || 3_600_000, 1000)

    body =
      %{
        "templateID" =>
          config["templateId"] || opts[:template_id] || System.get_env("E2B_TEMPLATE_ID") ||
            "base",
        "timeout" => timeout_sec,
        "envVars" => config["env"] || %{},
        "metadata" => Map.merge(%{"projectId" => config["projectId"]}, config["labels"] || %{}),
        "lifecycle" => %{
          "onTimeout" => %{"action" => "pause", "keepMemory" => true},
          "autoResume" => false
        }
      }
      |> then(fn m ->
        if config["volumeName"] do
          Map.put(m, "volumeMounts", %{config["volumeMountPath"] => config["volumeName"]})
        else
          m
        end
      end)

    data = req_json!(opts, api_key, :post, "/v2/sandboxes", body)
    id = data["sandboxID"] || data["id"]
    domain = data["domain"] || "e2b.app"

    allow_out = opts[:default_allow_out] || []

    if allow_out != [] do
      try do
        apply_network(opts, id, allow_out, %{})
      rescue
        e ->
          _ = destroy(opts, id)
          reraise e, __STACKTRACE__
      end
    end

    %{
      "id" => id,
      "status" => "running",
      "previewUrl" => preview_url(id, opts[:default_preview_port] || 5173, domain),
      "envdAccessToken" => data["envdAccessToken"]
    }
  end

  def describe(opts, id) do
    api_key = require_api_key!(opts)

    case req_json(opts, api_key, :get, "/sandboxes/#{URI.encode(id)}", nil) do
      {:ok, info} ->
        %{
          "id" => info["sandboxID"] || id,
          "status" => if(info["state"] == "paused", do: "sleeping", else: "running"),
          "ports" => [],
          "createdAt" => info["startedAt"]
        }

      {:error, 404} ->
        nil

      {:error, err} ->
        raise err
    end
  end

  def apply_network(opts, id, allow_out, net_opts \\ %{}) do
    api_key = require_api_key!(opts)

    payload =
      cond do
        net_opts["open"] == true ->
          %{"denyOut" => @non_public_ipv4_cidrs}

        is_list(allow_out) and allow_out != [] ->
          %{"allowOut" => allow_out, "denyOut" => ["0.0.0.0/0"]}

        true ->
          nil
      end

    if payload do
      req_json!(opts, api_key, :patch, "/sandboxes/#{URI.encode(id)}/network", payload)
    end

    :ok
  end

  def destroy(opts, id) do
    api_key = require_api_key!(opts)
    _ = req_json(opts, api_key, :delete, "/sandboxes/#{URI.encode(id)}", nil)
    :ok
  end

  defp require_api_key!(opts) do
    key = opts[:api_key] || System.get_env("E2B_API_KEY")

    if key in [nil, ""] do
      raise "E2B provider requires an API key (config.apiKey or E2B_API_KEY)"
    end

    key
  end

  defp req_json(opts, api_key, method, path, body) do
    base = String.trim_trailing(opts[:base_url] || @default_base_url, "/")

    headers =
      [{"x-api-key", api_key}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

    args =
      [
        method: method,
        url: base <> path,
        headers: headers,
        redirect: false,
        retry: false,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        raw = to_string(resp.body)
        {:ok, if(raw == "", do: %{}, else: Jason.decode!(raw))}

      {:ok, resp} when resp.status == 404 ->
        {:error, 404}

      {:ok, resp} ->
        {:error, "E2B API error (#{resp.status}): #{to_string(resp.body)}"}

      {:error, reason} ->
        {:error, "E2B request failed: #{reason}"}
    end
  end

  defp req_json!(opts, api_key, method, path, body) do
    case req_json(opts, api_key, method, path, body) do
      {:ok, data} -> data
      {:error, err} -> raise to_string(err)
    end
  end
end

defmodule Molecule.CodeSandbox.Flyio do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-code-sandbox-flyio`.
  """
  alias Molecule.CodeSandbox.Helpers

  @default_api_url "https://api.machines.dev/v1"

  defmodule ApiError do
    defexception [:message, :status]
  end

  def name, do: "flyio"
  def hosting_capabilities, do: %{"longLived" => true, "routable" => true}
  def supports_regional_egress_reconciliation?, do: true

  def app_name_for_project(prefix, project_id) when is_binary(prefix) and is_binary(project_id) do
    safe_prefix =
      prefix
      |> String.downcase()
      |> String.replace(~r/[^a-z0-9-]+/, "-")
      |> String.trim("-")

    safe_project =
      project_id
      |> String.downcase()
      |> String.replace(~r/[^a-z0-9-]+/, "-")
      |> String.trim("-")

    if safe_project == "" do
      raise "Cannot derive a Fly app name from projectId #{Jason.encode!(project_id)}"
    end

    candidate = "#{safe_prefix}-#{safe_project}"

    if byte_size(candidate) <= 63 do
      candidate
    else
      hash =
        :crypto.hash(:sha256, prefix <> "\0" <> project_id)
        |> Base.encode16(case: :lower)
        |> binary_part(0, 20)

      head = candidate |> binary_part(0, 42) |> String.trim_trailing("-")
      "#{head}-#{hash}"
    end
  end

  def parse_sandbox_id(id) when is_binary(id) do
    case String.split(id, ":", parts: 2) do
      [app, mid] when app != "" and mid != "" ->
        {app, mid}

      _ ->
        raise ~s|Invalid Fly sandbox id "#{id}" — expected "<app>:<machineId>".|
    end
  end

  def parse_sandbox_id(id),
    do: raise(~s|Invalid Fly sandbox id "#{inspect(id)}" — expected "<app>:<machineId>".|)

  def map_machine_state("started"), do: "running"
  def map_machine_state(s) when s in ["suspended", "suspending"], do: "sleeping"

  def map_machine_state(s)
      when s in ["creating", "starting", "restarting", "updating", "replacing", "migrated"],
      do: "creating"

  def map_machine_state(_), do: "stopped"

  def parse_egress_allowed_ports(nil), do: nil
  def parse_egress_allowed_ports(""), do: nil

  def parse_egress_allowed_ports(str) when is_binary(str) do
    entries = str |> String.split(",") |> Enum.map(&String.trim/1) |> Enum.reject(&(&1 == ""))

    if entries == [] do
      nil
    else
      Enum.map(entries, fn entry ->
        case Regex.run(~r/^(?:(tcp|udp):)?(\d+)$/i, entry) do
          [_, proto, port_s] ->
            port = String.to_integer(port_s)

            if port < 1 or port > 65_535 do
              raise ~s|Invalid Fly egress port "#{entry}" — expected tcp:N, udp:N, or N in 1-65535.|
            end

            %{
              "protocol" => if(proto == "", do: "tcp", else: String.downcase(proto)),
              "port" => port
            }

          _ ->
            raise ~s|Invalid Fly egress port "#{entry}" — expected tcp:N, udp:N, or N in 1-65535.|
        end
      end)
    end
  end

  def assert_private_routes_for_env!(env, declared_services) when is_map(env) do
    declared = Map.new(declared_services || [], fn s -> {s["app"], s["port"]} end)

    Enum.each(env, fn {_k, v} ->
      if is_binary(v) do
        case URI.parse(v) do
          %URI{host: host, port: port} when is_binary(host) ->
            if String.ends_with?(host, ".flycast") do
              app = String.replace_suffix(host, ".flycast", "")

              case Map.fetch(declared, app) do
                :error ->
                  raise ~s|Environment references undeclared Flycast service "#{app}" (#{host}).|

                {:ok, declared_port} ->
                  if port && port != declared_port do
                    raise ~s|Environment references Flycast service "#{app}" on port #{port}, expected #{declared_port}.|
                  end
              end
            end

          _ ->
            :ok
        end
      end
    end)

    :ok
  end

  def get(opts, id) do
    try do
      {app, mid} = parse_sandbox_id(id)
      token = require_token!(opts)

      case fly_req(opts, token, :get, "/apps/#{URI.encode(app)}/machines/#{URI.encode(mid)}", nil) do
        {:ok, %{"state" => "destroyed"}} ->
          nil

        {:ok, m} ->
          %{
            "id" => id,
            "status" => map_machine_state(m["state"]),
            "previewUrl" => "https://#{app}.fly.dev"
          }

        {:error, 404} ->
          nil

        {:error, err} ->
          raise err
      end
    rescue
      _ -> nil
    end
  end

  def destroy(opts, id, signal \\ nil) do
    if is_nil(signal) do
      raise "Fly destruction requires its lifecycle lock signal"
    end

    {app, mid} = parse_sandbox_id(id)
    token = require_token!(opts)

    _ =
      fly_req(
        opts,
        token,
        :delete,
        "/apps/#{URI.encode(app)}/machines/#{URI.encode(mid)}?force=true",
        nil
      )

    :ok
  end

  defp require_token!(opts) do
    tok =
      opts[:api_token] || System.get_env("FLY_API_TOKEN") || System.get_env("FLY_ACCESS_TOKEN")

    if tok in [nil, ""] do
      raise "No Fly API token — set FLY_API_TOKEN (or FLY_ACCESS_TOKEN), or pass config.apiToken."
    end

    tok
  end

  defp fly_req(opts, token, method, path, body) do
    base = String.trim_trailing(opts[:api_url] || @default_api_url, "/")

    headers =
      [{"authorization", "Bearer #{token}"}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

    args =
      [
        method: method,
        url: base <> path,
        headers: headers,
        redirect: false,
        retry: false,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        raw = to_string(resp.body)
        {:ok, if(raw == "", do: %{}, else: Jason.decode!(raw))}

      {:ok, resp} when resp.status == 404 ->
        {:error, 404}

      {:ok, resp} ->
        {:error,
         %ApiError{
           message:
             "Fly API #{String.upcase(to_string(method))} #{path}: #{resp.status} #{to_string(resp.body)}",
           status: resp.status
         }}

      {:error, reason} ->
        {:error, %ApiError{message: "Fly API #{method} #{path}: #{reason}", status: 0}}
    end
  end
end

defmodule Molecule.CodeSandbox.FlyioSprites do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-code-sandbox-flyio-sprites`.
  """
  alias Molecule.CodeSandbox.Helpers

  @default_base_url "https://api.sprites.dev"
  @shim_path "/etc/mol/sprites-access-shim.cjs"

  def name, do: "sprites"
  def shim_path, do: @shim_path

  def sprite_name_for(prefix, project_id) when is_binary(prefix) and is_binary(project_id) do
    sanitized =
      project_id
      |> String.downcase()
      |> String.replace(~r/[^a-z0-9-]+/, "-")
      |> String.trim("-")

    if sanitized == "" do
      raise "Cannot derive a sprite name from project id #{Jason.encode!(project_id)}."
    end

    String.slice("#{prefix}#{sanitized}", 0, 63)
  end

  def map_sprite_status("running"), do: "running"
  def map_sprite_status("warm"), do: "sleeping"
  def map_sprite_status("cold"), do: "stopped"
  def map_sprite_status(_), do: "creating"

  def render_platform_env(env, opts \\ []) when is_map(env) do
    extra_hosts = opts[:extra_vite_allowed_hosts] || []
    hosts = Enum.join([".sprites.app" | extra_hosts], ",")

    base =
      env
      |> Map.put_new("VITE_ALLOWED_HOSTS", hosts)
      |> Map.update(
        "NODE_OPTIONS",
        "--require #{@shim_path}",
        &"#{&1} --require #{@shim_path}"
      )

    base
    |> Enum.sort_by(&elem(&1, 0))
    |> Enum.map_join("\n", fn {k, v} ->
      if not Helpers.valid_env_name?(k) do
        raise ~s|Invalid environment variable name "#{k}" — must match [A-Za-z_][A-Za-z0-9_]*.|
      end

      clean_v = v |> to_string() |> String.replace(["\r", "\n"], "")
      "export #{k}=#{Helpers.shell_quote(clean_v)}"
    end)
  end

  def create(opts, config) do
    tok = require_token!(opts)

    if tpl = config["templateId"] do
      raise ~s|Sprites cannot boot from template "#{tpl}": checkpoints are per-sprite and cannot seed a new one. Warm the pool instead.|
    end

    Enum.each(Map.keys(config["env"] || %{}), fn k ->
      if not Helpers.valid_env_name?(k) do
        raise ~s|Invalid environment variable name "#{k}" — must match [A-Za-z_][A-Za-z0-9_]*.|
      end
    end)

    prefix = opts[:name_prefix] || "mol-"
    sname = sprite_name_for(prefix, config["projectId"])
    res = config["resources"] || %{}

    body = %{
      "name" => sname,
      "config" => %{
        "cpus" => res["cpu"] || 1,
        "ramMB" => res["memoryMB"] || 1024,
        "storageGB" => div(res["diskMB"] || 10_240, 1024)
      },
      "environment" => config["env"] || %{},
      "url_settings" => %{"auth" => opts[:url_auth] || "public"},
      "wait_for_capacity" => true
    }

    data = sprite_req!(opts, tok, :post, "/v1/sprites", body)

    %{
      "id" => data["id"] || data["name"] || sname,
      "status" => map_sprite_status(data["status"]),
      "previewUrl" => data["url"]
    }
  end

  def set_resources(opts, id, resources) do
    if not is_nil(resources["cpu"]) or not is_nil(resources["diskMB"]) do
      raise "Sprites resource policy can only change the memory ceiling; cpu/disk are fixed."
    end

    tok = require_token!(opts)

    if mem = resources["memoryMB"] do
      sprite_req!(opts, tok, :post, "/v1/sprites/#{URI.encode(id)}/policy/resources", %{
        "memory" => %{"limitMB" => mem}
      })
    end

    :ok
  end

  def destroy(opts, id) do
    tok = require_token!(opts)
    _ = sprite_req(opts, tok, :delete, "/v1/sprites/#{URI.encode(id)}", nil)
    :ok
  end

  defp require_token!(opts) do
    tok = opts[:token] || System.get_env("SPRITE_TOKEN")

    if tok in [nil, ""] do
      raise "Sprites provider needs a token: set SPRITE_TOKEN or pass config.token."
    end

    tok
  end

  defp sprite_req(opts, tok, method, path, body) do
    base =
      String.trim_trailing(
        opts[:base_url] || System.get_env("SPRITES_API_URL") || @default_base_url,
        "/"
      )

    headers =
      [{"authorization", "Bearer #{tok}"}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

    args =
      [
        method: method,
        url: base <> path,
        headers: headers,
        redirect: false,
        retry: false,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        raw = to_string(resp.body)
        {:ok, if(raw == "", do: %{}, else: Jason.decode!(raw))}

      {:ok, resp} when resp.status == 404 ->
        {:error, 404}

      {:ok, resp} ->
        {:error, "Sprites API error (#{resp.status}): #{to_string(resp.body)}"}

      {:error, reason} ->
        {:error, "Sprites request failed: #{reason}"}
    end
  end

  defp sprite_req!(opts, tok, method, path, body) do
    case sprite_req(opts, tok, method, path, body) do
      {:ok, data} -> data
      {:error, err} -> raise to_string(err)
    end
  end
end
