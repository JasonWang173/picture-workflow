"""Login endpoints for the workbench."""
from __future__ import annotations

import json
import secrets
import time
from collections import OrderedDict, deque
from contextlib import contextmanager
from ipaddress import ip_address
from threading import BoundedSemaphore, Lock

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from .accounts import AccountStore, DuplicateAccount, REMEMBER_SECONDS, normalize_phone

_HTTPS_COOKIE = "__Host-workflow_session"
_LOCAL_COOKIE = "workflow_local_session"
_PRIVATE_HEADERS = {"Cache-Control": "no-store"}
_MAX_AUTH_BODY_BYTES = 1024 * 1024


def _cookie_name(request: Request) -> str | None:
    if request.url.scheme == "https":
        return _HTTPS_COOKIE
    if request.url.hostname in {"localhost", "127.0.0.1", "::1"} and request.client:
        try:
            if ip_address(request.client.host).is_loopback:
                return _LOCAL_COOKIE
        except ValueError:
            pass
    return None


def current_account(store: AccountStore, request: Request):
    cookie = _cookie_name(request)
    return store.session(request.cookies.get(cookie, "")) if cookie else None


def account_payload(details: dict) -> dict:
    return {key: details[key] for key in ("username", "display_name", "phone_masked")}


def _active_session(details: dict) -> JSONResponse:
    account = account_payload(details)
    return JSONResponse({"account": account, "remembered": account if details["remembered"] else None,
                         "session_expires_at": details["expires_at"]}, headers=_PRIVATE_HEADERS)


def _session_response(cookie: str, account, remembered, *, session_token: str = "", status: int = 200,
                      max_age: int | None = None, expires_at: int | None = None):
    payload = {"account": account, "remembered": remembered}
    if expires_at is not None:
        payload["session_expires_at"] = expires_at
    response = JSONResponse(payload, headers=_PRIVATE_HEADERS, status_code=status)
    options = dict(httponly=True, secure=cookie == _HTTPS_COOKIE, samesite="strict", path="/")
    if session_token:
        response.set_cookie(cookie, session_token, max_age=max_age, **options)
    else:
        response.delete_cookie(cookie, **options)
        if remembered is None:
            response.delete_cookie(cookie + "_device", **options)
    return response


def check_origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if (origin and origin != f"{request.url.scheme}://{request.url.netloc}") or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(status_code=403, detail="请求来源不正确")


def _require_auth_post(request: Request) -> str:
    cookie = _cookie_name(request)
    if cookie is None:
        raise HTTPException(status_code=403, detail="请通过 HTTPS 登录")
    check_origin(request)
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(status_code=415, detail="登录请求格式不正确")
    return cookie


async def _auth_payload(request: Request) -> dict:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _MAX_AUTH_BODY_BYTES:
            raise HTTPException(status_code=413, detail="账号请求过大")
        body.extend(chunk)
    try:
        data = json.loads(body)
        if not isinstance(data, dict):
            raise ValueError()
    except (ValueError, RecursionError):
        raise HTTPException(status_code=400, detail="账号请求格式不正确") from None
    return data


def _phone(payload: dict) -> str:
    try:
        return normalize_phone(payload.get("phone"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc), headers=_PRIVATE_HEADERS) from None


def _required_text(value, message: str, max_length: int = _MAX_AUTH_BODY_BYTES) -> str:
    try:
        if not isinstance(value, str) or not value or len(value) > max_length:
            raise ValueError()
        value.encode("utf-8")
    except ValueError:
        raise HTTPException(status_code=400, detail=message, headers=_PRIVATE_HEADERS) from None
    return value


class _LoginLimits:
    def __init__(self):
        self.lock = Lock()
        self.attempts = OrderedDict()

    def allow(self, keys) -> bool:
        now = time.monotonic()
        with self.lock:
            counters = []
            for key, limit in keys:
                recent = self.attempts.setdefault(key, deque())
                self.attempts.move_to_end(key)
                while recent and recent[0] <= now - 300:
                    recent.popleft()
                counters.append((recent, limit))
            while len(self.attempts) > 4096:
                self.attempts.popitem(last=False)
            if any(len(recent) >= limit for recent, limit in counters):
                return False
            for recent, _ in counters:
                recent.append(now)
            return True


def create_account_router(store: AccountStore) -> APIRouter:
    router = APIRouter(prefix="/api/auth", tags=["账号"])
    limits = _LoginLimits()
    hash_slots = BoundedSemaphore(2)

    @contextmanager
    def credential_attempt(keys):
        if not hash_slots.acquire(blocking=False):
            raise HTTPException(status_code=429, detail="账号请求较多，请稍后重试", headers={"Retry-After": "2"})
        try:
            if not limits.allow(keys):
                raise HTTPException(status_code=429, detail="尝试次数过多，请稍后重试", headers={"Retry-After": "300"})
            yield
        finally:
            hash_slots.release()

    def resumed_session(cookie: str, device: str, previous: str, username: str | None = None):
        result = store.resume(device, username, previous)
        if not result:
            return None
        _, token = result
        details = store.session_details(token)
        if not details:
            return None
        remaining = details["expires_at"] - int(time.time())
        if remaining <= 0:
            return None
        account = account_payload(details)
        return _session_response(cookie, account, account, session_token=token, max_age=remaining,
                                 expires_at=details["expires_at"])

    @router.get("/session")
    def session(request: Request):
        cookie = _cookie_name(request)
        if cookie:
            token = request.cookies.get(cookie, "")
            details = store.session_details(token)
            if details:
                return _active_session(details)
            device = request.cookies.get(cookie + "_device", "")
            if device:
                restored = resumed_session(cookie, device, token)
                if restored:
                    return restored
        return JSONResponse({"account": None, "remembered": None}, headers=_PRIVATE_HEADERS)

    async def authenticate(request: Request, *, register: bool):
        cookie = _require_auth_post(request)
        payload = await _auth_payload(request)
        phone = _phone(payload) if register else ""
        try:
            username, password = payload["username"], payload["password"]
            remember = payload.get("remember_device", True)
            if not isinstance(remember, bool) or not isinstance(username, str) or not isinstance(password, str) or len(username) > 64:
                raise ValueError()
            password.encode("utf-8")
        except (ValueError, TypeError, KeyError):
            raise HTTPException(status_code=400, detail="请输入有效的账号和密码") from None
        ip = request.client.host if request.client else "unknown"
        keys = [(("register", ip), 12)] if register else [(("ip", ip), 40), (("account", username.strip().lower()), 12)]
        with credential_attempt(keys):
            previous_token = request.cookies.get(cookie, "")
            device = secrets.token_hex(32) if remember else ""
            device_args = dict(previous_device=request.cookies.get(cookie + "_device", ""), new_device=device)
            if register:
                try:
                    result = await run_in_threadpool(store.create, username, "", password, phone=phone,
                                                     previous_token=previous_token, **device_args)
                except DuplicateAccount as exc:
                    raise HTTPException(status_code=409, detail=str(exc)) from None
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from None
            else:
                result = await run_in_threadpool(store.sign_in, username, password, previous_token, **device_args)
        if result is None:
            raise HTTPException(status_code=401, detail="账号或密码错误")
        _, token = result
        details = await run_in_threadpool(store.session_details, token)
        if not details:
            raise HTTPException(status_code=401, detail="登录已失效，请重新登录", headers=_PRIVATE_HEADERS)
        account = account_payload(details)
        response = _session_response(cookie, account, account if remember else None, session_token=token,
                                     max_age=REMEMBER_SECONDS if remember else None, expires_at=details["expires_at"],
                                     status=201 if register else 200)
        options = dict(httponly=True, secure=cookie == _HTTPS_COOKIE, samesite="strict", path="/")
        if remember:
            response.set_cookie(cookie + "_device", device, max_age=REMEMBER_SECONDS, **options)
        else:
            response.delete_cookie(cookie + "_device", **options)
        return response

    @router.post("/login")
    async def login(request: Request):
        return await authenticate(request, register=False)

    @router.post("/register")
    async def register(request: Request):
        return await authenticate(request, register=True)

    @router.post("/reset-password")
    async def reset_password(request: Request):
        cookie = _require_auth_post(request)
        payload = await _auth_payload(request)
        username = _required_text(payload.get("username"), "请输入有效的账号", 64).strip()
        if not username:
            raise HTTPException(status_code=400, detail="请输入有效的账号", headers=_PRIVATE_HEADERS)
        phone = _phone(payload)
        password = _required_text(payload.get("new_password"), "请输入新密码")
        ip = request.client.host if request.client else "unknown"
        with credential_attempt([(("reset-ip", ip), 15), (("reset-account", username.lower()), 5)]):
            changed = await run_in_threadpool(store.reset_password_by_phone, username, phone, password)
        if not changed:
            raise HTTPException(status_code=401, detail="账号或绑定手机号不正确，无法重置密码", headers=_PRIVATE_HEADERS)
        return _session_response(cookie, None, None)

    @router.post("/bind-phone")
    async def bind_phone(request: Request):
        cookie = _require_auth_post(request)
        token = request.cookies.get(cookie, "")
        details = await run_in_threadpool(store.session_details, token)
        if not details:
            raise HTTPException(status_code=401, detail="登录已失效，请重新登录", headers=_PRIVATE_HEADERS)
        payload = await _auth_payload(request)
        username = details["username"]
        if payload.get("username") != username:
            raise HTTPException(status_code=409, detail="当前登录账号已变化，请重新打开绑定手机号", headers=_PRIVATE_HEADERS)
        phone = _phone(payload)
        current = _required_text(payload.get("current_password"), "请输入原密码")
        ip = request.client.host if request.client else "unknown"
        # Both forms verify the same current password and share the same attempt budget.
        with credential_attempt([(("change-ip", ip), 40), (("change-account", username), 12)]):
            try:
                masked = await run_in_threadpool(store.update_phone, token, username, current, phone)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc), headers=_PRIVATE_HEADERS) from None
        if masked is None:
            raise HTTPException(status_code=401, detail="登录已失效，请重新登录", headers=_PRIVATE_HEADERS)
        return _active_session({**details, "phone_masked": masked})

    @router.post("/change-password")
    async def change_password(request: Request):
        cookie = _require_auth_post(request)
        token = request.cookies.get(cookie, "")
        account = await run_in_threadpool(store.session, token)
        if not account:
            raise HTTPException(status_code=401, detail="登录已失效，请重新登录", headers=_PRIVATE_HEADERS)
        payload = await _auth_payload(request)
        if payload.get("username") != account["username"]:
            raise HTTPException(status_code=409, detail="当前登录账号已变化，请重新打开修改密码", headers=_PRIVATE_HEADERS)
        current, new = payload.get("current_password"), payload.get("new_password")
        try:
            if not isinstance(current, str) or not current or not isinstance(new, str) or not new:
                raise ValueError()
            current.encode("utf-8")
            new.encode("utf-8")
        except ValueError:
            raise HTTPException(status_code=400, detail="请输入有效的原密码和新密码", headers=_PRIVATE_HEADERS) from None
        ip = request.client.host if request.client else "unknown"
        with credential_attempt([(("change-ip", ip), 40), (("change-account", account["username"]), 12)]):
            try:
                changed = await run_in_threadpool(store.change_password, token, account["username"], current, new)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc), headers=_PRIVATE_HEADERS) from None
        if not changed:
            raise HTTPException(status_code=401, detail="登录已失效，请重新登录", headers=_PRIVATE_HEADERS)
        return _session_response(cookie, None, None)

    @router.post("/logout")
    def logout(request: Request, forget: bool = True):
        cookie = _require_auth_post(request)
        device = request.cookies.get(cookie + "_device", "")
        store.sign_out(request.cookies.get(cookie, ""), device=device, forget=forget)
        return _session_response(cookie, None, None if forget else store.remembered_account(device))

    @router.post("/resume/{username}")
    def resume(request: Request, username: str):
        cookie = _require_auth_post(request)
        device = request.cookies.get(cookie + "_device", "")
        response = resumed_session(cookie, device, request.cookies.get(cookie, ""), username)
        if not response:
            raise HTTPException(status_code=401, detail="此账号的快捷登录已失效，请使用密码登录", headers=_PRIVATE_HEADERS)
        return response

    return router
