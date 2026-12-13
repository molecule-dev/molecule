defmodule Molecule.ModelHosting do
  use Molecule.ProviderRegistry, "model-hosting"
  @endpoint ~r/\A[a-z][a-z0-9-]{0,48}[a-z0-9]\z/
  def endpoint_name_re, do: @endpoint

  def assert_deployable!(spec, caps, name) do
    fail = fn reason -> raise ArgumentError, "model-hosting (#{name}): #{reason}" end

    unless is_binary(spec["name"]) and Regex.match?(@endpoint, spec["name"]),
      do:
        fail.(
          "name \"#{spec["name"]}\" must be 2–50 lowercase letters, digits or \"-\", starting with a letter"
        )

    unless is_binary(spec["image"]) and String.trim(spec["image"]) != "",
      do: fail.("image is required")

    unless spec["port"] in 1..65535,
      do: fail.("port #{Map.get(spec, "port", "undefined")} is not a valid port")

    unless String.starts_with?(spec["healthPath"] || "", "/"),
      do: fail.("healthPath must start with \"/\"")

    scaling = spec["scaling"]
    min = scaling["minInstances"]
    max = scaling["maxInstances"]
    unless is_integer(min) and min >= 0, do: fail.("scaling.minInstances must be ≥ 0")

    unless is_integer(max) and max >= max(1, min),
      do: fail.("scaling.maxInstances must be ≥ 1 and ≥ minInstances")

    if min == 0 and !caps["scaleToZero"],
      do: fail.("this provider cannot scale to zero — set scaling.minInstances ≥ 1")

    [lo, hi] = caps["idleTimeoutRange"]
    idle = scaling["idleTimeoutSeconds"]

    if is_number(idle) and (idle < lo or idle > hi),
      do: fail.("scaling.idleTimeoutSeconds must be between #{lo} and #{hi} here")

    accelerator = spec["accelerator"]
    available = caps["accelerators"]

    if accelerator["kind"] == "cpu" and "cpu" not in available,
      do: fail.("this provider has no CPU-only instances — ask for a GPU")

    if accelerator["kind"] == "gpu" do
      vram = accelerator["minVramGb"]
      unless is_number(vram) and vram > 0, do: fail.("accelerator.minVramGb must be > 0")
      unless Enum.any?(available, &(&1 != "cpu")), do: fail.("this provider has no GPUs")
    end

    if spec["access"] == "private" and !caps["platformAuth"] and !spec["serverEnforcesAuth"],
      do:
        fail.(
          "access \"private\" needs serverEnforcesAuth: true here — this provider has no endpoint auth of its own, so the model server must check a key you pass in secretEnv"
        )

    :ok
  end
end
