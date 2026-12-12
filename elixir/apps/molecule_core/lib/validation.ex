defmodule Molecule.Validation do
  @moduledoc "Apply a schema function returning {:ok, value} or {:error, issues}."
  defmodule Error do
    defexception [:issues]
    def message(e), do: Jason.encode!(e.issues, pretty: true)
  end

  def safe_parse(schema, data) do
    case schema.(data) do
      {:ok, value} -> %{success: true, data: value}
      {:error, issues} -> %{success: false, error: %Error{issues: issues}}
    end
  end

  def validate(schema, data) do
    case safe_parse(schema, data) do
      %{success: true, data: value} -> value
      %{error: error} -> raise error
    end
  end

  def get_valid_props(%{name: name, schema: schema, props: props}) do
    validate(schema, props)
  rescue
    e in Error ->
      message =
        Enum.map_join(e.issues, ", ", fn issue ->
          "#{name}.#{Enum.join(issue[:path] || issue["path"], ".")}: #{issue[:message] || issue["message"]}"
        end)

      raise ArgumentError, message
  end

  def email?(v, strict \\ false)

  def email?(v, true),
    do:
      Regex.match?(
        ~r/^(([^<>()\[\]\\.,;:\s@"]+(\.[^<>()\[\]\\.,;:\s@"]+)*)|(".+"))@(((\[|)[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(\]|))|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))\z/u,
        v
      )

  def email?(v, _), do: Regex.match?(~r/^[^\s@]+@[^\s@]+\.[^\s@]+\z/u, v)

  def uuid?(v),
    do:
      Regex.match?(
        ~r/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}|ffffffff-ffff-ffff-ffff-ffffffffffff)\z/i,
        v
      )

  def uuid?(v, :v1_0_4),
    do:
      Regex.match?(
        ~r/^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}\z/i,
        v
      )
end
