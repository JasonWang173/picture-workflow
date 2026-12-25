from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException, Request

from .account_api import check_origin
from .naming_store import NamingStore, ProductConflict


def _write_origin(request: Request) -> None:
    check_origin(request)
    if not request.headers.get("origin"):
        raise HTTPException(403, "缺少请求来源")


async def _payload(request: Request, origin: None = Depends(_write_origin)) -> dict:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 16384:
            raise HTTPException(413, "命名信息过长")
        body.extend(chunk)
    try:
        data = json.loads(body)
        if isinstance(data, dict):
            return data
    except (ValueError, RecursionError):
        pass
    raise HTTPException(400, "命名信息格式不正确")


def _write(operation, *args, **kwargs):
    try:
        result = operation(*args, **kwargs)
    except ProductConflict as exc:
        raise HTTPException(409, str(exc)) from None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None
    except KeyError:
        raise HTTPException(404, "命名规则不存在") from None
    if result is False:
        raise HTTPException(404, "记录不存在")
    return result


def create_naming_router(store: NamingStore) -> APIRouter:
    router = APIRouter(prefix="/api/naming", tags=["团队命名"])

    @router.get("/rules")
    def rules():
        return {"rules": store.list_rules()}

    @router.post("/rules", status_code=201)
    def create_rule(request: Request, payload: dict = Depends(_payload)):
        return {"rule": _write(store.create_rule, payload, request.state.account["username"])}

    @router.put("/rules/{rule_id}")
    def update_rule(rule_id: str, request: Request, payload: dict = Depends(_payload)):
        return {"rule": _write(store.update_rule, rule_id, payload, request.state.account["username"])}

    @router.delete("/rules/{rule_id}", dependencies=[Depends(_write_origin)])
    def delete_rule(rule_id: str):
        return {"deleted": _write(store.delete_rule, rule_id)}

    @router.get("/products")
    def products(limit: int = 100):
        return {"products": store.list_products(limit)}

    @router.post("/products")
    def save_product(request: Request, payload: dict = Depends(_payload)):
        return {"product": _write(store.upsert_product, payload.get("product"), payload.get("product_id"),
                                  request.state.account["username"], replace=payload.get("replace", False))}

    @router.delete("/products/{record_id}", dependencies=[Depends(_write_origin)])
    def delete_product(record_id: str):
        return {"deleted": _write(store.delete_product, record_id)}

    return router
