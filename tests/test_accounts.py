from __future__ import annotations

import hashlib
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from food_compositor.account_api import create_account_router
from food_compositor.accounts import AccountStore, REMEMBER_SECONDS, SESSION_SECONDS, mask_phone, normalize_phone
import server
from auth_helpers import authenticated_client, temporary_accounts

SITE = 'https://workbench.test'
COOKIE = '__Host-workflow_session'
DEVICE = COOKIE + '_device'
PASSWORD = 'only a test password 25'
PHONE = '13812345678'
OTHER_PHONE = '15900004321'
RESET = '/api/auth/reset-password'
BIND = '/api/auth/bind-phone'
EMPTY_SESSION = {'account': None, 'remembered': None, 'remembered_accounts': [], 'session_expires_at': None}


class MandatoryLoginTest(unittest.TestCase):
    def setUp(self):
        self.store = temporary_accounts(self)
        self.root = self.store.path.parent
        self.client = TestClient(server.app, base_url=SITE, client=('auth-tests', 1))
        self.addCleanup(self.client.close)

    def test_only_service_and_auth_endpoints_and_static_files_are_public(self):
        for method, path in (
            ('GET', 'templates'), ('POST', 'templates'), ('GET', 'templates/abc/file'),
            ('GET', 'demo-available'), ('GET', 'demo-assets/product'), ('POST', 'compose'),
            ('POST', 'compose-batch'), ('POST', 'batches/reserve'), ('GET', 'batches/abc/status'),
            ('GET', 'batches/abc/downloads/xyz'), ('PUT', 'batches/abc/files/product/1'),
            ('GET', 'composition-archive'), ('GET', 'composition-archive/version'),
            ('POST', 'composition-archive/batch/trash'), ('POST', 'composition-archive/batch/restore'),
            ('POST', 'composition-archive/export-zip'), ('GET', 'composition-archive/abc/image?thumb=1'),
            ('DELETE', 'composition-archive/abc'), ('GET', 'idle-gallery'), ('GET', 'idle-gallery/version'),
            ('GET', 'convert/jobs'), ('POST', 'converter/reserve'), ('GET', 'converter/capabilities'),
            ('GET', 'studio/logos'), ('GET', 'studio/poster-presets'), ('GET', 'studio/recipes'),
            ('POST', 'studio/batches'), ('GET', 'studio/fonts'), ('POST', 'studio/preview'),
            ('GET', 'auth-other'), ('GET', 'health/private'), ('GET', 'future-feature'),
        ):
            with self.subTest(method=method, path=path):
                response = self.client.request(method, '/api/' + path)
                self.assertEqual(response.status_code, 401)
                self.assertEqual(response.json(), {'detail': '请先登录账号'})
                if path.startswith('composition-archive'):
                    self.assertEqual(response.headers['cache-control'], 'private, no-store')
                    self.assertIn('Cookie', response.headers['vary'])
                else:
                    self.assertEqual(response.headers['cache-control'], 'no-store')
                self.assertNotIn('set-cookie', response.headers)
        (self.root / 'assets').mkdir()
        (self.root / 'index.html').write_text('login', encoding='utf-8')
        with patch.object(server, 'WEB_DIST', self.root), patch.object(server, 'reserve_bytes', return_value=0):
            for path in ('/api/health', '/api/ready', '/api/auth/session', '/', '/workbench'):
                response = self.client.get(path)
                self.assertEqual(response.status_code, 200, path)
                self.assertNotIn('set-cookie', response.headers)
        self.assertEqual(self.client.post('/api/auth/change-password', json={}).json()['detail'], '登录已失效，请重新登录')
        self.assertFalse(self.store.path.exists())

    def test_auth_also_applies_below_a_proxy_mount(self):
        mounted = TestClient(server.app, base_url=SITE, root_path='/workbench')
        self.addCleanup(mounted.close)
        self.assertEqual(mounted.get('/workbench/api/health').status_code, 200)
        self.assertEqual(mounted.get('/workbench/api/templates').status_code, 401)

    def test_same_account_shares_jobs_but_other_account_cannot_use_them(self):
        alice = authenticated_client(self, 'alice')
        second = authenticated_client(self, 'alice')
        bob = authenticated_client(self, 'bob')
        for client in (alice, bob):
            client.cookies.set('composition_workspace', 'f' * 64)
        expected = hashlib.sha256(b'account:alice').hexdigest()
        with patch.object(server, 'BATCH_ROOT', self.root), patch.object(server.conversion_jobs, 'root', self.root):
            for path in ('/api/batches/reserve', '/api/converter/reserve'):
                with patch.object(server, 'current_account', wraps=server.current_account) as lookup:
                    response = alice.post(path)
                    lookup.assert_called_once()
                self.assertNotIn('set-cookie', response.headers)
                task = response.json()
                state = (server._read_batch_status(self.root / task['batch_id']) if 'batch_id' in task
                         else server.conversion_jobs.read(task['id']))
                self.assertEqual((state['owner'], state['username']), (expected, 'alice'))
                self.assertEqual(second.get(task['status_url']).status_code, 200)
                self.assertEqual(bob.get(task['status_url']).status_code, 404)

    def test_persistent_credentials_cannot_be_replayed_after_revocation_or_expiry(self):
        now = int(time.time())
        for action in ('logout', 'change-password', 'reset', 'disable', 'expire'):
            with self.subTest(action=action):
                name = action.replace('-', '')
                with patch('food_compositor.accounts.time.time', return_value=now):
                    response = self.client.post('/api/auth/register', json={'phone': PHONE, 'username': name, 'password': PASSWORD})
                self.assertEqual(response.status_code, 201)
                self.assertEqual(response.json()['session_expires_at'], now + REMEMBER_SECONDS)
                self.assertEqual(response.headers['set-cookie'].count('Max-Age=2592000'), 1)
                token, device = self.client.cookies[COOKIE], self.client.cookies[DEVICE]
                if action == 'logout':
                    self.client.cookies.delete(DEVICE)
                    self.client.post('/api/auth/logout', json={}).raise_for_status()
                elif action == 'change-password':
                    self.client.post('/api/auth/change-password', json={
                        'username': name, 'current_password': PASSWORD, 'new_password': 'replacement',
                    }).raise_for_status()
                elif action == 'reset':
                    self.store.reset_password(name, 'replacement')
                elif action == 'disable':
                    self.store.set_enabled(name, False)
                    self.store.set_enabled(name, True)
                else:
                    self.client.cookies.jar.clear_session_cookies()
                    with patch('food_compositor.accounts.time.time', return_value=now + REMEMBER_SECONDS - 1):
                        self.assertEqual(self.client.get('/api/demo-available').status_code, 401)
                        self.client.post('/api/auth/resume/' + name, json={}).raise_for_status()
                        self.assertEqual(self.client.get('/api/demo-available').status_code, 200)
                with patch('food_compositor.accounts.time.time', return_value=now + (REMEMBER_SECONDS if action == 'expire' else 1)):
                    self.client.cookies.set(COOKIE, token, domain='workbench.test')
                    self.client.cookies.set(DEVICE, device, domain='workbench.test')
                    self.assertEqual(self.client.get('/api/demo-available').status_code, 401)
                    self.assertIsNone(self.client.get('/api/auth/session').json()['account'])
                    self.assertIsNone(self.store.remembered_account(device))


class AccountSchemaTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'accounts.sqlite3'
        self.store = AccountStore(self.path)

    def test_missing_database_stays_missing_for_session_operations(self):
        token = 'a' * 64
        self.assertIsNone(self.store.session(token))
        self.assertIsNone(self.store.remembered_account(token))
        self.assertFalse(self.store.change_password(token, 'alice', PASSWORD, 'new'))
        self.assertIsNone(self.store.resume(token, 'alice', token))
        self.store.sign_out(token, device=token)
        self.assertFalse(self.path.exists())

    def test_phone_column_migration_is_idempotent_and_preserves_accounts_and_sessions(self):
        account, token = self.store.create('alice', '小李', PASSWORD, previous_token='', new_device='d' * 64)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""CREATE TABLE legacy (
                id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
                salt BLOB NOT NULL, password_hash BLOB NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
            )""")
            db.execute("INSERT INTO legacy SELECT id, username, display_name, salt, password_hash, enabled FROM accounts")
            db.execute("DROP TABLE accounts")
            db.execute("ALTER TABLE legacy RENAME TO accounts")
        for _ in range(2):
            upgraded = AccountStore(self.path)
            self.assertEqual(upgraded.session(token), account)
            self.assertIsNone(upgraded.session_details(token)['phone_masked'])
            self.assertEqual(upgraded.remembered_account('d' * 64), account)
        self.assertEqual(upgraded.sign_in('alice', PASSWORD)[0], account)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT phone FROM accounts").fetchone(), ('',))
            columns = [r for r in db.execute("PRAGMA table_info(accounts)") if r[1] == 'phone']
            self.assertEqual([r[2:5] for r in columns], [('TEXT', 1, "''")])

    def test_phone_normalization_masking_and_store_validation(self):
        self.assertEqual(normalize_phone(' \t138 1234\n5678 '), PHONE)
        self.assertEqual(mask_phone(PHONE), '138****5678')
        for invalid in (None, '', '138', '12812345678', '138123456789', '1381234567９', '138-1234-5678', 13812345678):
            with self.subTest(invalid=invalid):
                self.assertIsNone(mask_phone(invalid))
                with self.assertRaisesRegex(ValueError, '请输入有效的 11 位中国大陆手机号'):
                    normalize_phone(invalid)
        with self.assertRaisesRegex(ValueError, '手机号'):
            self.store.create('alice', '', PASSWORD, phone='bad')
        with self.assertRaisesRegex(ValueError, '请输入新密码'):
            self.store.reset_password_by_phone('alice', PHONE, '')
        self.assertFalse(self.store.reset_password_by_phone('not valid', PHONE, PASSWORD))

    def test_wal_and_cached_schema_keep_session_reads_free_of_ddl_and_write_transactions(self):
        device = 'a' * 64
        statements = []

        def connect(*args, **kwargs):
            db = sqlite3.Connection(*args, **kwargs)
            db.set_trace_callback(statements.append)
            return db

        with patch.object(self.store, '_initialize_schema', wraps=self.store._initialize_schema) as initialize:
            account, token = self.store.create('Alice', '小李', PASSWORD, previous_token='', new_device=device)
            with patch('sqlite3.connect', connect):
                for _ in range(4):
                    self.assertEqual(self.store.session(token), account)
                    self.assertEqual(self.store.remembered_account(device), account)
            initialize.assert_called_once()
        self.assertEqual(statements.count('PRAGMA schema_version'), 8)
        self.assertFalse(any(sql.strip().upper().startswith(('CREATE', 'ALTER', 'PRAGMA TABLE_INFO', 'BEGIN'))
                             for sql in statements))
        with self.store._connect() as db:
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
            self.assertEqual(db.execute('PRAGMA synchronous').fetchone()[0], 1)
            self.assertEqual(db.execute('PRAGMA busy_timeout').fetchone()[0], 5000)
            self.assertEqual(db.execute('PRAGMA foreign_keys').fetchone()[0], 1)

    def test_legacy_device_and_linked_session_migrate_once_and_do_not_reappear(self):
        device, token = 'b' * 64, 'c' * 64
        digest = hashlib.sha256(device.encode()).hexdigest()
        expires = int(time.time()) + 120
        self.store.create('alice', '李', PASSWORD)
        with self.store._connect() as db:
            db.execute('DROP TABLE device_accounts')
            db.execute('DROP TABLE account_sessions')
            db.execute('''CREATE TABLE account_sessions (
                token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL,
                device_hash TEXT REFERENCES remembered_devices(token_hash) ON DELETE CASCADE
            )''')
            db.execute('INSERT INTO remembered_devices VALUES (?, 1, ?)', (digest, expires))
            db.execute('INSERT INTO remembered_devices VALUES (?, 1, 0)', ('0' * 64,))
            db.execute('INSERT INTO account_sessions VALUES (?, 1, ?, ?)',
                       (hashlib.sha256(token.encode()).hexdigest(), expires, digest))
        for _ in range(2):
            upgraded = AccountStore(self.path)
            self.assertTrue(upgraded.session_details(token)['remembered'])
            self.assertEqual(upgraded.remembered_accounts(device),
                             [{'username': 'alice', 'display_name': '李', 'expires_at': expires}])
            with upgraded._connect() as db:
                self.assertEqual(db.execute('SELECT COUNT(*) FROM device_accounts').fetchone()[0], 1)
        self.assertIsNone(upgraded.resume(device, None, ''))
        _, resumed = upgraded.resume(device, 'ALICE', '')
        self.assertEqual(upgraded.session_details(resumed)['expires_at'], expires)
        self.assertTrue(upgraded.forget_device_account(device, 'alice'))
        self.assertIsNone(upgraded.session(token))
        self.assertIsNone(upgraded.session(resumed))
        self.assertEqual(AccountStore(self.path).remembered_accounts(device), [])

    def test_device_evicts_least_recent_login_and_checks_session_binding(self):
        device = 'a' * 64
        with patch('food_compositor.accounts._password_hash', return_value=b'test'):
            for letter in 'abcdefghijkl':
                self.store.create(letter, '', PASSWORD, previous_token='', new_device=device)
            _, first = self.store.resume(device, 'a', '')
            self.store.create('m', '', PASSWORD, previous_token='', new_device=device)
        self.assertEqual([a['username'] for a in self.store.remembered_accounts(device)], list('malkjihgfedc'))
        self.assertIsNone(self.store.resume(device, 'b', ''))
        self.assertIsNotNone(self.store.session(first))
        with self.store._connect() as db:
            db.execute("UPDATE device_accounts SET expires_at = 0 WHERE account_id = 1")
        self.assertIsNone(self.store.session(first))
        self.assertIsNone(self.store.resume(device, 'a', ''))

    def test_concurrent_session_checks_and_sign_ins(self):
        account, token = self.store.create('Alice', '小李', PASSWORD, previous_token='')
        store = AccountStore(self.path)
        start = threading.Barrier(6)

        def worker(i):
            start.wait(timeout=5)
            if i < 2:
                signed_in, issued = store.sign_in('alice', PASSWORD)
                self.assertEqual(signed_in, account)
                self.assertEqual(store.session(issued), account)
            else:
                for _ in range(12):
                    self.assertEqual(store.session(token), account)

        with patch.object(store, '_initialize_schema', wraps=store._initialize_schema) as initialize, \
                ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(worker, range(6)))
            initialize.assert_called_once()


class AccountTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'accounts.sqlite3'
        self.store = AccountStore(self.path)
        self.store.create('Alice', '小李', PASSWORD)
        self.client = self.make_client()

    def make_client(self, base=SITE, **kwargs):
        app = FastAPI()
        app.include_router(create_account_router(AccountStore(self.path)))
        client = TestClient(app, base_url=base, **kwargs)
        self.addCleanup(client.close)
        return client

    def login(self, client=None, password=PASSWORD, username='Alice'):
        return (client or self.client).post('/api/auth/login', json={'username': username, 'password': password})

    def test_registration_requires_phone_and_all_session_responses_mask_it(self):
        register = '/api/auth/register'
        payload = {'username': 'zs', 'password': PASSWORD}
        for fields in ({}, {'phone': None}, {'phone': 13812345678}, {'phone': ''}, {'phone': '12812345678'},
                       {'phone': '1381234567８'}, {'phone': '138123456789'}):
            response = self.client.post(register, json={**payload, **fields})
            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.json(), {'detail': '请输入有效的 11 位中国大陆手机号'})
        created = self.client.post(register, json={**payload, 'phone': ' 138 1234 5678 '})
        self.assertEqual(created.status_code, 201, created.text)
        token = self.client.cookies[COOKIE]
        self.assertEqual(self.store.session(token), {'username': 'zs', 'display_name': 'zs'})
        self.assertNotIn('phone', self.store.session_details(token))
        checked = self.client.get('/api/auth/session')
        self.client.cookies.delete(COOKIE)
        chooser = self.client.get('/api/auth/session')
        self.assertNotIn('set-cookie', chooser.headers)
        self.assertIsNone(chooser.json()['account'])
        self.assertNotIn('phone', chooser.text)
        self.assertNotIn('138****5678', chooser.text)
        self.assertEqual(chooser.json()['remembered_accounts'], [
            {'username': 'zs', 'display_name': 'zs', 'expires_at': created.json()['session_expires_at']},
        ])
        self.assertEqual(chooser.json()['remembered'], chooser.json()['remembered_accounts'][0])
        resumed = self.client.post('/api/auth/resume/zs', json={})
        for result in (created, checked, resumed, self.login(username='zs')):
            self.assertTrue(result.is_success, result.text)
            self.assertNotIn(PHONE, result.text)
            self.assertEqual(result.headers['cache-control'], 'private, no-store')
            self.assertEqual(result.headers['vary'], 'Cookie')
            expected = {'username': 'zs', 'display_name': 'zs', 'phone_masked': '138****5678'}
            self.assertEqual(result.json()['account'], expected)
            self.assertEqual(result.json()['remembered'], expected)

    def test_phone_reset_revokes_only_target_account_on_every_device(self):
        self.store.create('zs', '', PASSWORD, phone=PHONE)
        other, temporary, unrelated = self.make_client(), self.make_client(), self.make_client()
        for client in (self.client, other):
            self.login(client, username='zs').raise_for_status()
        self.login(unrelated).raise_for_status()
        temporary.post('/api/auth/login', json={'username': 'zs', 'password': PASSWORD, 'remember_device': False}).raise_for_status()
        sessions = [client.cookies[COOKIE] for client in (self.client, other, temporary)]
        devices = [client.cookies[DEVICE] for client in (self.client, other)]
        result = self.client.post(RESET, json={'username': ' ZS ', 'phone': '138 1234 5678', 'new_password': '更改后的密码'})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json(), EMPTY_SESSION)
        self.assertEqual(result.headers['set-cookie'].count('Max-Age=0'), 2)
        self.assertIsNone(self.client.cookies.get(COOKIE))
        self.assertIsNone(self.client.cookies.get(DEVICE))
        for token in sessions:
            self.assertIsNone(self.store.session(token))
        for device in devices:
            self.assertIsNone(self.store.remembered_account(device))
        self.assertIsNone(other.get('/api/auth/session').json()['account'])
        self.assertEqual(other.post('/api/auth/resume/zs', json={}).status_code, 401)
        self.assertEqual(unrelated.get('/api/auth/session').json()['account']['username'], 'alice')
        self.assertEqual(self.login(username='zs').status_code, 401)
        self.assertEqual(self.login(username='zs', password='更改后的密码').json()['account']['phone_masked'], '138****5678')

    def test_phone_reset_failure_does_not_disclose_account_state_or_revoke_credentials(self):
        self.store.create('disabled', '', PASSWORD, phone=PHONE)
        self.store.set_enabled('disabled', False)
        self.store.create('bound', '', PASSWORD, phone=OTHER_PHONE)
        self.login(username='bound').raise_for_status()
        original = self.client.cookies[COOKIE]
        for username in ('missing', 'disabled', 'alice', 'bound', 'bad name'):
            result = self.client.post(RESET, json={'username': username, 'phone': PHONE, 'new_password': 'updated'})
            self.assertEqual(result.status_code, 401)
            self.assertEqual(result.json(), {'detail': '账号或绑定手机号不正确，无法重置密码'})
            self.assertEqual(result.headers['cache-control'], 'private, no-store')
            self.assertEqual(result.headers['vary'], 'Cookie')
            self.assertNotIn('set-cookie', result.headers)
        self.assertEqual(self.store.session(original)['username'], 'bound')
        self.login(username='bound').raise_for_status()

    def test_reset_and_bind_require_secure_transport_same_origin_json_and_valid_fields(self):
        insecure = self.make_client('http://workbench.test')
        for endpoint in (RESET, BIND):
            self.assertEqual(insecure.post(endpoint, json={}).status_code, 403)
            self.assertEqual(self.client.post(endpoint, json={}, headers={'Origin': 'https://elsewhere.test'}).status_code, 403)
            self.assertEqual(self.client.post(endpoint, json={}, headers={'Sec-Fetch-Site': 'cross-site'}).status_code, 403)
            self.assertEqual(self.client.post(endpoint, data={'abc': '123'}).status_code, 415)
        payload = {'username': 'alice', 'phone': PHONE, 'new_password': 'updated'}
        for invalid in ({'username': '  '}, {'username': 'a' * 65}, {'username': 42}, {'phone': '138'},
                        {'phone': 13812345678}, {'new_password': ''}, {'new_password': 1}, {'new_password': '\ud800'}):
            response = self.client.post(RESET, content=json.dumps({**payload, **invalid}),
                                        headers={'Content-Type': 'application/json'})
            self.assertEqual(response.status_code, 400, response.text)
        self.assertEqual(self.client.post(RESET, json=[]).status_code, 400)

    def test_phone_reset_limits_normalized_account_and_ip_independently(self):
        payload = {'phone': PHONE, 'new_password': 'new'}
        with patch.object(AccountStore, 'reset_password_by_phone', return_value=False) as reset:
            for index in range(5):
                name = ' ALIce ' if index % 2 else 'alice'
                self.assertEqual(self.client.post(RESET, json={**payload, 'username': name}).status_code, 401)
            blocked = self.client.post(RESET, json={**payload, 'username': 'Alice'})
            self.assertEqual(blocked.status_code, 429)
            self.assertEqual(blocked.headers['retry-after'], '300')
            for index in range(10):
                self.assertEqual(self.client.post(RESET, json={**payload, 'username': f'user{index}'}).status_code, 401)
            self.assertEqual(self.client.post(RESET, json={**payload, 'username': 'fresh'}).status_code, 429)
            self.assertEqual(reset.call_count, 15)

    def test_bind_and_replace_phone_require_password_and_do_not_extend_session(self):
        fields = {'username': 'alice', 'current_password': PASSWORD, 'phone': PHONE}
        self.assertEqual(self.client.post(BIND, json=fields).status_code, 401)
        initial = self.login().json()
        self.assertIsNone(initial['account']['phone_masked'])
        cookies = dict(self.client.cookies)
        self.assertEqual(self.client.post(BIND, json={**fields, 'username': 'bob'}).status_code, 409)
        for bad in ({'phone': 'bad'}, {'phone': None}, {'current_password': 'wrong'}, {'current_password': ''}):
            self.assertEqual(self.client.post(BIND, json={**fields, **bad}).status_code, 400)
        self.assertIsNone(self.client.get('/api/auth/session').json()['account']['phone_masked'])
        for phone, masked in ((PHONE, '138****5678'), (OTHER_PHONE, '159****4321')):
            response = self.client.post(BIND, json={**fields, 'phone': phone})
            self.assertEqual(response.status_code, 200)
            self.assertNotIn(phone, response.text)
            self.assertEqual(response.json()['account']['phone_masked'], masked)
            self.assertEqual(response.json(), self.client.get('/api/auth/session').json())
            self.assertEqual(response.json()['session_expires_at'], initial['session_expires_at'])
            self.assertEqual(dict(self.client.cookies), cookies)
        reset = {'username': 'alice', 'new_password': 'updated'}
        anonymous = self.make_client()
        self.assertEqual(anonymous.post(RESET, json={**reset, 'phone': PHONE}).status_code, 401)
        self.assertEqual(anonymous.post(RESET, json={**reset, 'phone': OTHER_PHONE}).status_code, 200)
        self.assertIsNone(self.client.get('/api/auth/session').json()['account'])

    def test_revocation_during_current_password_check_prevents_binding(self):
        from food_compositor.accounts import _password_hash
        self.login().raise_for_status()
        token = self.client.cookies[COOKIE]

        def revoked(password, salt):
            self.store.sign_out(token)
            return _password_hash(password, salt)

        with patch('food_compositor.accounts._password_hash', side_effect=revoked):
            self.assertIsNone(self.store.update_phone(token, 'alice', PASSWORD, PHONE))
        self.assertIsNone(self.login().json()['account']['phone_masked'])

    def test_login_survives_reload_and_new_app_instance_then_logout_revokes_token(self):
        self.assertIsNone(self.client.get('/api/auth/session').json()['account'])
        wrong = self.login(password='incorrect')
        self.assertEqual(wrong.status_code, 401)
        self.assertEqual(wrong.json(), self.login(username='nobody').json())
        logged_in = self.login()
        self.assertEqual(logged_in.status_code, 200, logged_in.text)
        expected = {'username': 'alice', 'display_name': '小李', 'phone_masked': None}
        self.assertEqual(logged_in.json()['account'], expected)
        for flag in ('HttpOnly', 'Secure', 'SameSite=strict', 'Path=/'):
            self.assertIn(flag, logged_in.headers['set-cookie'])
        self.assertEqual(logged_in.headers['cache-control'], 'private, no-store')
        token = self.client.cookies.get(COOKIE)
        self.assertNotIn(PASSWORD.encode(), self.path.read_bytes())
        self.assertNotIn(token.encode(), self.path.read_bytes())

        recovered = self.make_client()
        recovered.cookies.set(COOKIE, token)
        self.assertEqual(recovered.get('/api/auth/session').json()['account'], expected)
        self.assertEqual(self.client.post('/api/auth/logout', json={}).status_code, 200)
        self.assertIsNone(recovered.get('/api/auth/session').json()['account'])

    def test_password_reset_disablement_and_expiry_invalidate_sessions(self):
        self.assertEqual(self.login().status_code, 200)
        self.store.reset_password('alice', 'another test password 26')
        self.assertIsNone(self.client.get('/api/auth/session').json()['account'])
        self.assertEqual(self.login().status_code, 401)
        self.assertEqual(self.login(password='another test password 26').status_code, 200)
        with closing(sqlite3.connect(self.path)) as database, database:
            database.execute('UPDATE account_sessions SET expires_at = 0')
            database.execute('UPDATE remembered_devices SET expires_at = 0')
            database.execute('UPDATE device_accounts SET expires_at = 0')
        self.assertIsNone(self.client.get('/api/auth/session').json()['account'])
        self.assertEqual(self.login(password='another test password 26').status_code, 200)
        self.store.set_enabled('alice', False)
        self.assertIsNone(self.client.get('/api/auth/session').json()['account'])
        self.assertEqual(self.login(password='another test password 26').status_code, 401)
        self.store.set_enabled('alice', True)
        self.assertEqual(self.login(password='another test password 26').status_code, 200)

    def test_login_transport_origin_and_failed_attempt_limits(self):
        http = self.make_client('http://workbench.test')
        self.assertEqual(self.login(http).status_code, 403)
        local = self.make_client('http://127.0.0.1', client=('127.0.0.1', 12345))
        local_login = self.login(local)
        self.assertEqual(local_login.status_code, 200)
        local_cookie = next(h for h in local_login.headers.get_list('set-cookie') if h.startswith('workflow_local_session='))
        for flag in ('HttpOnly', 'SameSite=strict', 'Path=/'):
            self.assertIn(flag, local_cookie)
        self.assertNotIn('Max-Age', local_cookie)
        local_device = next(h for h in local_login.headers.get_list('set-cookie') if h.startswith('workflow_local_session_device='))
        self.assertIn('Max-Age=2592000', local_device)
        self.assertNotIn('Secure', local_device)
        self.assertNotIn('Secure', local_cookie)
        self.assertEqual(local.get('/api/auth/session').json()['account']['username'], 'alice')
        wrong_origin = self.client.post('/api/auth/login', headers={'origin': 'https://elsewhere.test'},
                                        json={'username': 'Alice', 'password': PASSWORD})
        self.assertEqual(wrong_origin.status_code, 403)
        self.assertEqual(self.client.post('/api/auth/login', files={'username': (None, 'alice')}).status_code, 415)
        for _ in range(12):
            self.assertEqual(self.login(username='!').status_code, 401)
        self.assertEqual(self.login(username='!').status_code, 429)

    def test_signing_in_with_an_existing_cookie_rotates_the_token(self):
        self.assertEqual(self.login().status_code, 200)
        original = self.client.cookies.get(COOKIE)
        self.assertEqual(self.login().status_code, 200)
        self.assertNotEqual(self.client.cookies.get(COOKIE), original)
        self.assertIsNone(self.store.session(original))

    def test_change_password_signs_out_every_device_then_new_login_can_remember_again(self):
        other = self.make_client()
        temporary = self.make_client()
        coworker = self.make_client()
        self.store.create('zs', '', PASSWORD)
        self.login(coworker, username='zs').raise_for_status()
        self.login().raise_for_status()
        self.login(other).raise_for_status()
        temporary.post('/api/auth/login', json={'username': 'alice', 'password': PASSWORD, 'remember_device': False}).raise_for_status()
        old_sessions = [c.cookies.get(COOKIE) for c in (self.client, other, temporary)]
        old_devices = [c.cookies.get(DEVICE) for c in (self.client, other)]
        payload = {'username': 'alice', 'current_password': PASSWORD, 'new_password': '新'}
        changed = self.client.post('/api/auth/change-password', json=payload)
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(changed.json(), EMPTY_SESSION)
        self.assertIsNone(self.client.cookies.get(COOKIE))
        self.assertIsNone(self.client.cookies.get(DEVICE))
        for token in old_sessions:
            self.assertIsNone(self.store.session(token))
        for device in old_devices:
            self.assertIsNone(self.store.remembered_account(device))
        self.assertEqual(other.post('/api/auth/resume/alice', json={}).status_code, 401)
        self.assertEqual(self.login(other).status_code, 401)
        self.assertEqual(coworker.get('/api/auth/session').json()['account']['username'], 'zs')
        for client in (self.client, other):
            self.login(client, password='新').raise_for_status()
            if client is self.client:
                self.assertNotIn(client.cookies.get(DEVICE), old_devices)
            else:
                self.assertEqual(client.cookies.get(DEVICE), old_devices[1])
            client.post('/api/auth/logout?forget=false', json={}).raise_for_status()
            self.assertEqual(client.post('/api/auth/resume/alice', json={}).json()['account']['username'], 'alice')

    def test_change_password_requires_active_session_and_original_password(self):
        endpoint = '/api/auth/change-password'
        valid = {'username': 'alice', 'current_password': PASSWORD, 'new_password': 'new'}
        self.assertEqual(self.client.post(endpoint, json=valid).status_code, 401)
        self.login().raise_for_status()
        self.assertEqual(self.client.post(endpoint, json=valid, headers={'Origin': 'https://other.test'}).status_code, 403)
        self.assertEqual(self.client.post(endpoint, json={**valid, 'username': 'zs'}).status_code, 409)
        for invalid in ({'current_password': 'incorrect'}, {'new_password': ''}, {'new_password': PASSWORD}, {'new_password': 42}):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.client.post(endpoint, json={**valid, **invalid}).status_code, 400)
        self.assertEqual(self.client.get('/api/auth/session').json()['account']['username'], 'alice')
        self.client.post('/api/auth/logout?forget=false', json={}).raise_for_status()
        self.assertEqual(self.client.post(endpoint, json=valid).status_code, 401)
        self.login().raise_for_status()

    def test_revocation_during_password_verification_cannot_commit_change(self):
        self.login().raise_for_status()
        token = self.client.cookies.get(COOKIE)
        from food_compositor.accounts import _new_password

        def revoke_before_commit(password):
            self.store.sign_out(token)
            return _new_password(password)

        with patch('food_compositor.accounts._new_password', side_effect=revoke_before_commit):
            self.assertFalse(self.store.change_password(token, 'alice', PASSWORD, 'new'))
        self.login().raise_for_status()

    def test_browser_restart_and_legacy_device_resume_share_fixed_deadline(self):
        now = int(time.time())
        with patch('food_compositor.accounts.time.time', return_value=now):
            login = self.login()
        device_header = next(h for h in login.headers.get_list('set-cookie') if h.startswith(DEVICE + '='))
        self.assertIn('Max-Age=2592000', device_header)
        for flag in ('HttpOnly', 'Secure', 'SameSite=strict', 'Path=/'):
            self.assertIn(flag, device_header)
        session_header = next(h for h in login.headers.get_list('set-cookie') if h.startswith(COOKIE + '='))
        self.assertNotIn('Max-Age', session_header)
        self.assertNotIn('expires=', session_header.lower())
        for flag in ('HttpOnly', 'Secure', 'SameSite=strict', 'Path=/'):
            self.assertIn(flag, session_header)
        deadline = now + REMEMBER_SECONDS
        self.assertEqual(login.json()['session_expires_at'], deadline)
        token = self.client.cookies[COOKIE]
        with patch('food_compositor.accounts.time.time', return_value=now + 10 * 86400):
            active = self.client.get('/api/auth/session')
            self.assertEqual(active.json(), login.json())
            self.assertNotIn('set-cookie', active.headers)
        device = self.client.cookies.get(DEVICE)
        self.assertNotIn(device.encode(), self.path.read_bytes())
        self.assertIsNone(self.store.session(device))
        self.assertIsNone(self.store.remembered_account(token))
        self.client.cookies.jar.clear_session_cookies()
        self.assertIsNone(self.client.cookies.get(COOKIE))
        self.assertEqual(self.client.cookies[DEVICE], device)

        browser = self.make_client()
        browser.cookies.set(DEVICE, device, domain='workbench.test')
        with patch('food_compositor.accounts.time.time', return_value=deadline - 1234):
            chooser = browser.get('/api/auth/session')
            self.assertIsNone(chooser.json()['account'])
            self.assertEqual(chooser.json()['remembered_accounts'], login.json()['remembered_accounts'])
            self.assertNotIn('set-cookie', chooser.headers)
            self.assertEqual(chooser.headers['cache-control'], 'private, no-store')
            self.assertEqual(chooser.headers['vary'], 'Cookie')
            selected = browser.post('/api/auth/resume/alice', json={})
            self.assertEqual(selected.json(), login.json())
            self.assertIn('Max-Age=1234;', selected.headers['set-cookie'])
            self.assertEqual(self.store.session_details(browser.cookies.get(COOKIE))['expires_at'], deadline)
        self.assertEqual(browser.post('/api/auth/resume/alice', json={}, headers={'origin': 'https://other.test'}).status_code, 403)
        self.assertEqual(browser.post('/api/auth/resume/someone', json={}).status_code, 401)
        with patch('food_compositor.accounts.time.time', return_value=now + REMEMBER_SECONDS - 1):
            resumed = browser.post('/api/auth/resume/alice', json={})
            self.assertEqual(resumed.status_code, 200)
            self.assertIn('Max-Age=1;', resumed.headers['set-cookie'])
            self.assertEqual(browser.get('/api/auth/session').json()['account'], login.json()['account'])
            main, device_header = resumed.headers.get_list('set-cookie')
            self.assertNotIn('Max-Age', main)
            self.assertTrue(device_header.startswith(DEVICE + '='))
        with patch('food_compositor.accounts.time.time', return_value=now + REMEMBER_SECONDS):
            self.assertIsNone(self.store.session(token))
            self.assertIsNone(self.store.remembered_account(device))
            self.assertEqual(browser.get('/api/auth/session').json(), EMPTY_SESSION)
            self.assertEqual(browser.post('/api/auth/resume/alice', json={}).status_code, 401)

    def test_logout_keep_forget_and_switch_affect_only_this_browser(self):
        other = self.make_client()
        self.login(other)
        self.login()
        device = self.client.cookies.get(DEVICE)
        active = self.client.cookies.get(COOKIE)
        paused = self.client.post('/api/auth/logout?forget=false', json={})
        self.assertIsNone(paused.json()['account'])
        self.assertEqual(paused.json()['remembered']['username'], 'alice')
        self.assertIsNone(self.store.session(active))
        self.assertEqual(self.client.post('/api/auth/resume/alice', json={}).status_code, 200)
        self.assertEqual(self.login(username='unknown').status_code, 401)
        self.assertEqual(self.client.get('/api/auth/session').json()['remembered']['username'], 'alice')
        replacement = self.client.post('/api/auth/register', json={'phone': PHONE, 'username': 'zs', 'password': 'x'})
        self.assertEqual(replacement.json()['remembered']['username'], 'zs')
        self.assertEqual(self.client.cookies[DEVICE], device)
        self.assertEqual([a['username'] for a in replacement.json()['remembered_accounts']], ['zs', 'alice'])
        remaining = self.client.post('/api/auth/logout', json={'forget': True})
        self.assertEqual(remaining.json()['remembered']['username'], 'alice')
        self.assertEqual(self.client.cookies[DEVICE], device)
        self.assertIsNone(self.client.cookies.get(COOKIE))
        self.assertEqual(self.client.post('/api/auth/resume/zs', json={}).status_code, 401)
        self.assertEqual(other.post('/api/auth/resume/alice', json={}).status_code, 200)

    def test_multiple_accounts_keep_independent_deadlines_and_opt_out(self):
        now = int(time.time())
        self.store.create('zs', '', PASSWORD)
        self.store.create('ls', '', PASSWORD)
        with patch('food_compositor.accounts.time.time', return_value=now):
            self.login().raise_for_status()
        device = self.client.cookies[DEVICE]
        with patch('food_compositor.accounts.time.time', return_value=now + 90):
            self.login(username='zs').raise_for_status()
            once = self.client.post('/api/auth/login', json={
                'username': 'ls', 'password': PASSWORD, 'remember_device': False,
            })
            self.assertIsNone(once.json()['remembered'])
            self.assertEqual([a['username'] for a in once.json()['remembered_accounts']], ['zs', 'alice'])
            self.assertEqual(self.client.cookies[DEVICE], device)
            self.assertEqual(self.client.post('/api/auth/resume/ls', json={}).status_code, 401)
            token = self.client.cookies[COOKIE]
            paused = self.client.post('/api/auth/logout', json={'forget': False})
            self.assertEqual(paused.json()['remembered_accounts'], once.json()['remembered_accounts'])
            self.assertIsNone(self.store.session(token))
            resumed = self.client.post('/api/auth/resume/alice', json={})
            self.assertEqual(resumed.json()['session_expires_at'], now + REMEMBER_SECONDS)
            self.assertIn('Max-Age=2592000', resumed.headers['set-cookie'])
            self.assertEqual([a['username'] for a in resumed.json()['remembered_accounts']], ['alice', 'zs'])
        result = self.client.post('/api/auth/login', json={
            'username': 'alice', 'password': PASSWORD, 'remember_device': False,
        })
        self.assertIsNone(result.json()['remembered'])
        self.assertEqual(self.client.cookies[DEVICE], device)
        self.assertEqual([a['username'] for a in result.json()['remembered_accounts']], ['zs'])
        self.assertEqual(self.client.post('/api/auth/resume/alice', json={}).status_code, 401)
        self.client.post('/api/auth/resume/zs', json={}).raise_for_status()

    def test_forget_device_is_scoped_to_account_and_device(self):
        self.store.create('zs', '', PASSWORD, phone=PHONE)
        other = self.make_client()
        self.login(other).raise_for_status()
        self.login().raise_for_status()
        self.login(username='zs').raise_for_status()
        device, active = self.client.cookies[DEVICE], self.client.cookies[COOKIE]
        _, alice = self.store.resume(device, 'alice', '')
        forget = '/api/auth/forget-device'
        for endpoint in (forget, '/api/auth/resume/zs'):
            self.assertEqual(self.client.post(endpoint, content='{}').status_code, 415)
            self.assertEqual(self.client.post(endpoint, json={}, headers={'Sec-Fetch-Site': 'cross-site'}).status_code, 403)
        self.assertEqual(self.client.post(forget, json={'username': '?'}).status_code, 400)
        result = self.client.post(forget, json={'username': 'Alice'})
        self.assertEqual(result.json()['account']['username'], 'zs')
        self.assertEqual([a['username'] for a in result.json()['remembered_accounts']], ['zs'])
        self.assertNotIn('set-cookie', result.headers)
        self.assertIsNone(self.store.session(alice))
        self.assertEqual(self.client.cookies[COOKIE], active)
        self.assertEqual(self.client.cookies[DEVICE], device)
        other.post('/api/auth/resume/alice', json={}).raise_for_status()
        last = self.client.post(forget, json={'username': 'zs'})
        self.assertEqual(last.json(), EMPTY_SESSION)
        self.assertIsNone(self.client.cookies.get(COOKIE))
        self.assertIsNone(self.client.cookies.get(DEVICE))
        self.assertIsNone(self.store.session(active))

    def test_resume_rate_limit_and_failed_selection_do_not_change_session(self):
        self.login().raise_for_status()
        for _ in range(60):
            failure = self.client.post('/api/auth/resume/unknown', json={})
            self.assertEqual(failure.status_code, 401)
            self.assertEqual(failure.json()['remembered_accounts'][0]['username'], 'alice')
        self.assertEqual(self.client.post('/api/auth/resume/alice', json={}).status_code, 429)
        self.assertEqual(self.client.get('/api/auth/session').json()['account']['username'], 'alice')
        self.assertEqual(self.client.post('/api/auth/logout', json={'forget': 'false'}).status_code, 400)

    def test_opt_out_password_reset_and_disablement_revoke_remembered_login(self):
        self.login()
        old = self.client.cookies.get(DEVICE)
        result = self.client.post('/api/auth/login', json={'username': 'alice', 'password': PASSWORD, 'remember_device': False})
        self.assertEqual(result.status_code, 200)
        self.assertIsNone(result.json()['remembered'])
        main = next(h for h in result.headers.get_list('set-cookie') if h.startswith(COOKIE + '='))
        self.assertNotIn('Max-Age', main)
        self.assertNotIn('expires=', main.lower())
        self.assertAlmostEqual(result.json()['session_expires_at'], time.time() + SESSION_SECONDS, delta=2)
        self.client.cookies.jar.clear_session_cookies()
        self.assertIsNone(self.client.get('/api/auth/session').json()['account'])
        self.assertIsNone(self.store.remembered_account(old))
        self.assertIsNone(self.client.cookies.get(DEVICE))
        self.login()
        self.store.reset_password('alice', PASSWORD + '2')
        self.assertEqual(self.client.post('/api/auth/resume/alice', json={}).status_code, 401)
        self.login(password=PASSWORD + '2')
        self.store.set_enabled('alice', False)
        self.store.set_enabled('alice', True)
        self.assertEqual(self.client.post('/api/auth/resume/alice', json={}).status_code, 401)

    def test_existing_session_table_upgrades_without_losing_active_sessions(self):
        login = self.login()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('ALTER TABLE account_sessions RENAME TO original_sessions')
            db.execute('CREATE TABLE account_sessions(token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)')
            db.execute('INSERT INTO account_sessions SELECT token_hash, account_id, expires_at FROM original_sessions')
            db.execute('DROP TABLE original_sessions')
            db.execute('DROP TABLE remembered_devices')
        self.assertEqual(self.client.get('/api/auth/session').json(), {**login.json(), 'remembered': None})
        self.login()
        self.assertEqual(self.client.post('/api/auth/resume/alice', json={}).status_code, 200)

    def test_registration_logs_in_and_rejects_duplicate_or_invalid_accounts(self):
        register = '/api/auth/register'
        payload = {'username': 'Zs', 'password': PASSWORD, 'phone': PHONE}
        self.assertEqual(self.client.post(register, json={**payload, 'password': ''}).status_code, 400)
        self.assertEqual(self.client.post(register, json=payload, headers={'Origin': 'https://other.test'}).status_code, 403)
        self.assertEqual(self.client.post(register, json=payload).status_code, 201)
        expected = {'username': 'zs', 'display_name': 'zs', 'phone_masked': '138****5678'}
        self.assertEqual(self.client.get('/api/auth/session').json()['account'], expected)
        self.assertEqual(self.client.post(register, json={**payload, 'username': 'ZS'}).status_code, 409)
        self.client.post('/api/auth/logout', json={})
        self.assertEqual(self.login(username='ZS').json()['account'], expected)

    def test_short_and_long_passwords_round_trip_without_truncation(self):
        for username, password in (('single', 'x'), ('longpass', '长🔑' * 6000 + '尾')):
            with self.subTest(username=username):
                response = self.client.post('/api/auth/register', json={'phone': PHONE, 'username': username, 'password': password})
                self.assertEqual(response.status_code, 201, response.text)
                self.client.post('/api/auth/logout', json={})
                self.assertEqual(self.login(username=username, password=password + '!').status_code, 401)
                self.assertEqual(self.login(username=username, password=password).status_code, 200)
        self.store.reset_password('alice', '新')
        self.assertEqual(self.login(password='新').status_code, 200)

    def test_new_accounts_accept_only_english_initials_including_one_letter(self):
        for name in ('zs1', 'z.s', 'z s', '张三', 'Ａ', 'K', '', 'a' * 33):
            with self.subTest(name=name):
                response = self.client.post('/api/auth/register', json={'phone': PHONE, 'username': name, 'password': PASSWORD})
                self.assertEqual(response.status_code, 400)
        for name in ('Q', 'a' * 32):
            response = self.client.post('/api/auth/register', json={'phone': PHONE, 'username': name, 'password': PASSWORD})
            self.assertEqual(response.status_code, 201)
            self.assertEqual(self.login(username=name).json()['account']['username'], name.lower())

    def test_legacy_username_still_supports_login_and_maintenance(self):
        with closing(sqlite3.connect(self.path)) as database, database:
            database.execute("UPDATE accounts SET username = 'old-user.01' WHERE username = 'alice'")
        name = 'OLD-USER.01'
        self.assertEqual(self.login(username=name).status_code, 200)
        self.store.set_enabled(name, False)
        self.assertEqual(self.login(username=name).status_code, 401)
        self.store.set_enabled(name, True)
        password = 'a replacement password'
        self.store.reset_password(name, password)
        self.assertEqual(self.login(username=name, password=password).status_code, 200)
