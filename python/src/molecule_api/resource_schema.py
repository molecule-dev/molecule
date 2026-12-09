"""Pydantic schema equivalents for the resource framework's validation utilities."""

from copy import deepcopy
from typing import Any, Literal, TypedDict

from pydantic import AliasChoices, BaseModel, Field, ValidationError, create_model


class _Success[T: BaseModel](TypedDict):
    success: Literal[True]
    data: T


class _Failure(TypedDict):
    success: Literal[False]
    error: ValidationError


class _PropsBody[T: BaseModel](BaseModel):
    props: T | None = None
    error: str | None = None


class _Response[T: BaseModel](BaseModel):
    statusCode: int
    body: _PropsBody[T] | list[T]


class ResourceSchema(BaseModel):
    name: str
    table_name: str = Field(
        validation_alias=AliasChoices("tableName", "table_name"),
        serialization_alias="tableName",
    )
    props_schema: type[BaseModel] = Field(
        validation_alias=AliasChoices("schema", "props_schema"),
        serialization_alias="schema",
    )


def response_schema(props_schema: type[BaseModel]) -> type[BaseModel]:
    # Pydantic specializes this model using a runtime schema argument.
    return _Response[props_schema]  # type: ignore[valid-type]


def validate[T: BaseModel](schema: type[T], data: object) -> T:
    return schema.model_validate(data)


def safe_parse[T: BaseModel](schema: type[T], data: object) -> _Success[T] | _Failure:
    try:
        return {"success": True, "data": validate(schema, data)}
    except ValidationError as error:
        return {"success": False, "error": error}


def partial(schema: type[BaseModel]) -> type[BaseModel]:
    fields: dict[str, Any] = {}
    for key, original in schema.model_fields.items():
        info = deepcopy(original)
        info.default = None
        info.default_factory = None
        fields[key] = (info.annotation if info.annotation is not None else Any, info)
    return create_model(
        f"Partial{schema.__name__}", __config__=schema.model_config, **fields
    )


def pick(schema: type[BaseModel], *keys: str) -> type[BaseModel]:
    fields: dict[str, Any] = {}
    for key in keys:
        info = deepcopy(schema.model_fields[key])
        fields[key] = (info.annotation if info.annotation is not None else Any, info)
    return create_model(
        f"Selected{schema.__name__}", __config__=schema.model_config, **fields
    )
