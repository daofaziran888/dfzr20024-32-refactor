"""通用接口契约；模块字段由领域服务持有，不再为每个模块复制一份模型类。"""
from __future__ import annotations

from typing import Any, Generic, TypeVar

from pydantic import AliasChoices, BaseModel, Field

T = TypeVar("T")


class PageResult(BaseModel, Generic[T]):
    items: list[T]
    total: int
    page: int = 1
    size: int = 20


class ActionResult(BaseModel):
    ok: bool
    message: str
    entry: dict[str, Any] | None = None


class EntryPayload(BaseModel):
    values: dict[str, Any] = Field(default_factory=dict)
    remark: str | None = None


class ActionPayload(BaseModel):
    action: str
    remark: str | None = None
    # 客户端为每次动作提交生成的稳定编号；重试同一编号只会拿到原回执，
    # 不会把已经提交的确认动作再做一遍。兼容不同的命名方式。
    request_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("request_id", "requestId", "idempotency_key"),
    )
