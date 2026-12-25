"""Real SQLite accounts and server-issued sessions, isolated per test case."""
from __future__ import annotations

import tempfile
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import server

SITE = 'https://workbench.test'
COOKIE = '__Host-workflow_session'
PASSWORD = 'test fixture password'


def temporary_accounts(case):
    if not hasattr(case, '_accounts_dir'):
        directory = tempfile.TemporaryDirectory()
        case.addCleanup(directory.cleanup)
        case._accounts_dir = Path(directory.name)
        database = patch.object(server.account_store, 'path', case._accounts_dir / 'accounts.sqlite3')
        database.start()
        case.addCleanup(database.stop)
    return server.account_store


def authenticated_client(case, username='zs', *, app=server.app):
    store = temporary_accounts(case)
    if any(row['username'] == username for row in store.list_accounts()):
        _, token = store.sign_in(username, PASSWORD)
    else:
        _, token = store.create(username, '', PASSWORD, previous_token='')
    client = TestClient(app, base_url=SITE)
    case.addCleanup(client.close)
    client.cookies.set(COOKIE, token, domain='workbench.test')
    return client
