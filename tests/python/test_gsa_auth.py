import importlib.util
import http.server
import io
import json
import plistlib
import re
from pathlib import Path
import sys
import threading
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('gsa_auth_helper', ROOT / 'scripts/gsa-auth-helper.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

entry_spec = importlib.util.spec_from_file_location('sidelink_entry', ROOT / 'python-bundle/entry.py')
entry = importlib.util.module_from_spec(entry_spec)
entry_spec.loader.exec_module(entry)


# What SideLink passes in: who asks, and which machine.
CLIENT = {name: f'client {name}' for name in helper.CLIENT_HEADERS}
MACHINE = {name: f'machine {name}' for name in helper.MACHINE_HEADERS}
ANISETTE = {**CLIENT, **MACHINE, 'X-Apple-I-MD-RINFO': '50660608', 'X-Apple-I-MD-LU': 'old', 'X-Apple-Locale': 'old'}


class SameClientTests(unittest.TestCase):
    """Apple refuses a sign-in that names no app, or another computer than the identity was made with."""

    def test_names_everything_sidelink_names(self):
        source = (ROOT / 'src/server/apple/apple-client.ts').read_text(encoding='utf-8')
        named = re.findall(r"^  '([\w-]+)':", source, re.MULTILINE)

        self.assertEqual(sorted(named), sorted(helper.CLIENT_HEADERS))

    def test_the_sign_in_and_the_code_say_the_same(self):
        with mock.patch.object(helper, 'requests') as requests:
            requests.request.return_value = plist_answer({'Response': {'Status': {'ec': 0}}})
            helper.gsa_request({'o': 'init', 'cpd': helper.build_cpd(ANISETTE)}, ANISETTE)
        sign_in = requests.request.call_args.kwargs
        body = plistlib.loads(sign_in['data'])['Request']['cpd']
        code = helper.build_2fa_headers('a token', ANISETTE)

        for headers in (sign_in['headers'], code):
            self.assertEqual({name: headers[name] for name in CLIENT}, CLIENT)
            self.assertEqual(headers['Connection'], 'close')
        for place in (body, code):
            self.assertEqual({name: place[name] for name in MACHINE}, MACHINE)
        self.assertEqual(body['capp'], CLIENT['X-Apple-Client-App-Name'])
        self.assertEqual(code['X-Apple-I-MD-RINFO'], '50660608')

    def test_tells_apple_nothing_it_would_compare_in_vain(self):
        self.assertEqual(set(helper.build_cpd(ANISETTE)) - set(MACHINE), {'bootstrap', 'icscrec', 'pbe', 'prkgen', 'svct', 'loc', 'capp'})


class RefusalTests(unittest.TestCase):
    """What Apple says reaches SideLink as a number, whatever form it has."""

    def auth(self, response):
        with mock.patch.object(helper, 'requests') as requests:
            requests.request.return_value = response
            result = helper.handle_command({'command': 'auth', 'username': 'nobody@example.com', 'password': 'none', 'anisette': ANISETTE})
        self.assertEqual(requests.request.call_count, 1)
        return result

    def test_a_number_with_a_text(self):
        result = self.auth(plist_answer({'Response': {'Status': {'ec': -20970, 'em': 'Unable to sign in'}}}))
        self.assertEqual((result['error'], result['error_code'], result['error_message']), (True, -20970, 'Unable to sign in'))

    def test_nothing_was_sent(self):
        never_sent = [
            helper.ConnectTimeout(), helper.SSLError('certificate'), helper.ProxyError('no proxy'),
            helper.NoConnection(mock.Mock(reason=helper.NewConnectionError(None, 'no route'))),
        ]
        maybe_sent = [helper.NoConnection('Connection aborted.'), helper.NoConnection(mock.Mock(reason=TimeoutError()))]
        with mock.patch.object(helper, 'requests') as requests:
            for errors, code in ((never_sent, helper.NOT_SENT), (maybe_sent, helper.NO_ANSWER)):
                for error in errors:
                    requests.request.side_effect = error
                    self.assertEqual({(name, helper.handle_command(asked)['error_code']) for name, asked in EVERY_COMMAND.items()}, {(name, code) for name in EVERY_COMMAND})
            self.assertEqual(helper.handle_command(EVERY_COMMAND['password'])['step'], 'init')

    def test_the_program_has_no_other_way_to_ask_apple(self):
        source = (ROOT / 'scripts/gsa-auth-helper.py').read_text(encoding='utf-8')
        self.assertEqual(re.findall(r'\brequests\.(?!exceptions)\w+', source), ['requests.request'])
        commands = set(re.findall(r'command == "(\w+)"', source)) - {'__self_check__'}
        self.assertEqual({asked['command'] for asked in EVERY_COMMAND.values()}, commands)

    def test_too_many_requests_is_never_lost_whatever_comes_with_it(self):
        for name, asked in EVERY_COMMAND.items():
            for what, garbage in GARBAGE.items():
                with mock.patch.object(helper, 'requests') as requests:
                    requests.request.return_value = answer_with(garbage, 429)
                    result = helper.handle_command(asked)
                self.assertEqual((result['error'], result['error_code'], result['http_status']), (True, 429, 429), f'{name}: {what}')

    def test_a_number_without_words_is_a_no(self):
        for name, asked in EVERY_COMMAND.items():
            for body in ({'ec': -20209}, {'ec': '-20209'}, {'Status': {'ec': -20209}}, {'Response': {'Status': {'ec': -20209}}}, {'service_errors': [{'code': -20209}]}, {'service_errors': [{'code': '-20209', 'message': None}]},
                         # A lock counts also when it is not the first, or stands beside something unreadable.
                         {'service_errors': [{'code': -21669}, {'code': -20209}]}, {'service_errors': [{}, {'code': -20209}]}, {'service_errors': [{'code': -21669}], 'Status': {'ec': -20209}}):
                for form in (plistlib.dumps, lambda body: json.dumps(body).encode()):
                    if None in str(body).split() or 'None' in str(body) and form is plistlib.dumps:
                        continue
                    with mock.patch.object(helper, 'requests') as requests:
                        requests.request.return_value = answer_with(form(body))
                        result = helper.handle_command(asked)
                    self.assertEqual((result['error'], result['error_code']), (True, -20209), f'{name}: {body}')

    def test_what_looks_like_a_no_and_cannot_be_read_is_no_yes(self):
        for name, asked in EVERY_COMMAND.items():
            for what, garbage in GARBAGE.items():
                if what in ('a page', 'nothing', 'a list', 'only a word'):
                    continue
                with mock.patch.object(helper, 'requests') as requests:
                    requests.request.return_value = answer_with(garbage)
                    result = helper.handle_command(asked)
                self.assertEqual((result['error'], result['error_code'], result['http_status']), (True, helper.NO_ANSWER, 200), f'{name}: {what}')

    def test_the_status_counts_also_when_the_rest_breaks_off(self):
        said = {}

        class Apple(http.server.BaseHTTPRequestHandler):
            def answer(self):
                self.rfile.read(int(self.headers.get('Content-Length') or 0))
                self.send_response(said['status'])
                self.send_header('Content-Length', '16')
                self.end_headers()
                self.wfile.write(b'no')

            do_GET = do_POST = do_PUT = answer

            def log_message(self, *_args):
                pass

        server = http.server.HTTPServer(('127.0.0.1', 0), Apple)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        request = helper.requests.request
        here = lambda method, _url, **more: request(method, f'http://127.0.0.1:{server.server_port}/', **more)
        with mock.patch.object(helper.requests, 'request', side_effect=here):
            for name, asked in EVERY_COMMAND.items():
                for status, code in ((429, 429), (503, 503), (200, helper.NO_ANSWER)):
                    said['status'] = status
                    result = helper.handle_command(asked)
                    self.assertEqual((result['error'], result['error_code'], result['http_status']), (True, code, status), name)

    def test_a_page(self):
        for status in (429, 503):
            result = self.auth(FakeResponse(status))
            self.assertEqual((result['error'], result['error_code'], result['error_message'], result['http_status']), (True, status, f'HTTP {status}', status))

    def test_too_many_requests_is_told_beside_every_reason(self):
        sign_in = {'command': 'auth', 'username': 'nobody@example.com', 'password': 'none'}
        token = {'command': 'app_tokens', 'adsid': 'id', 'idms_token': 'token', 'sk': 'c2s=', 'c': 'Yw=='}
        code = {'adsid': 'id', 'idms_token': 'token'}
        sms_reason = {'service_errors': [{'code': '-28248', 'message': 'No.'}]}
        for request, answer, reason in [
            (sign_in, plist_answer({'Response': {'Status': {'ec': -29004, 'em': 'No.'}}}, 429), -29004),
            (sign_in, plist_answer({'Response': {'Status': {'ec': 0}, 'sp': 's2k'}}, 429), 429),
            (token, plist_answer({'Response': {'Status': {'ec': -22406, 'em': 'No.'}}}, 429), -22406),
            ({'command': '2fa_trigger', **code}, FakeResponse(429, sms_reason), -28248),
            ({'command': '2fa_validate', 'code': '123456', **code}, plist_answer({'ec': -21669, 'em': 'No.'}, 429), -21669),
            ({'command': '2fa_validate', 'code': '123456', 'phone_id': 1, **code}, FakeResponse(429, sms_reason), -28248),
            ({'command': 'sms_2fa', 'phone_id': 1, **code}, FakeResponse(429, sms_reason), -28248),
        ]:
            with mock.patch.object(helper, 'requests') as requests:
                requests.request.return_value = answer
                result = helper.handle_command({**request, 'anisette': ANISETTE})
                self.assertEqual(len(requests.method_calls), 1)
            self.assertEqual((result['error'], result['error_code'], result['http_status']), (True, reason, 429), request['command'])

    def test_a_no_inside_an_answer_that_looks_fine_is_a_no(self):
        code = {'adsid': 'id', 'idms_token': 'token', 'anisette': ANISETTE}
        for command, more in [('2fa_trigger', {}), ('2fa_validate', {'code': '123456'}), ('2fa_validate', {'code': '123456', 'phone_id': 1}), ('sms_2fa', {'phone_id': 1})]:
            for answer in (FakeResponse(200, {'service_errors': [{'code': '-21669', 'message': 'No.'}]}), plist_answer({'ec': -21669, 'em': 'No.'})):
                with mock.patch.object(helper, 'requests') as requests:
                    requests.request.return_value = answer
                    result = helper.handle_command({'command': command, **code, **more})
                self.assertEqual((result['error'], result['error_code']), (True, -21669), command)
                self.assertFalse(result.get('validated') or result.get('sent') or result.get('triggered'))

    def test_a_yes_says_what_it_looked_like_and_no_value(self):
        for answer, looks in [
            (FakeResponse(), 'HTTP 200, page'),
            (FakeResponse(200, {'phoneNumber': {'id': 1, 'number': 'secret'}, 'securityCode': '123456'}), 'HTTP 200, JSON with phoneNumber, securityCode'),
            (plist_answer({'ec': 0, 'token': 'secret'}), 'HTTP 200, plist with ec, token'),
        ]:
            self.assertEqual(helper.describe(answer), looks)


CODE = {'adsid': 'id', 'idms_token': 'token', 'anisette': ANISETTE}
EVERY_COMMAND = {
    'password': {'command': 'auth', 'username': 'nobody@example.com', 'password': 'none', 'anisette': ANISETTE},
    'token': {'command': 'app_tokens', 'sk': 'c2s=', 'c': 'Yw==', **CODE},
    'a code to the devices': {'command': '2fa_trigger', **CODE},
    'a code by SMS': {'command': 'sms_2fa', 'phone_id': 1, **CODE},
    'the code from a device': {'command': '2fa_validate', 'code': '123456', **CODE},
    'the code from an SMS': {'command': '2fa_validate', 'code': '123456', 'phone_id': 1, **CODE},
}
GARBAGE = {
    'a page': b'<html></html>', 'nothing': b'', 'a list': b'[1]', 'only a word': b'"no"',
    'a status that is a word': plistlib.dumps({'Response': {'Status': 'no'}}),
    'a status at the top that is a word': plistlib.dumps({'Status': 'no'}),
    'an answer that is a word': plistlib.dumps({'Response': 'no'}),
    'a number that is none': plistlib.dumps({'Response': {'Status': {'ec': 'many'}}}),
    'a part of a number': plistlib.dumps({'Response': {'Status': {'ec': 0.5}}}), 'less than a number at the top': plistlib.dumps({'ec': -0.5}),
    'words without a number': plistlib.dumps({'Response': {'Status': {'em': 'No.'}}}), 'words at the top without a number': plistlib.dumps({'em': 'No.'}),
    'errors without a number': b'{"service_errors": [{}]}', 'an error that is a word': b'{"service_errors": ["no"]}', 'errors that are a word': b'{"service_errors": "no"}',
}


def answer_with(content, status_code=200):
    response = FakeResponse(status_code)
    response.content = content
    return response


class FakeResponse:
    def __init__(self, status_code=200, body=None):
        self.status_code = status_code
        self.ok = status_code < 400
        self.content = json.dumps(body).encode() if body is not None else b'<html></html>'

    def json(self):
        return json.loads(self.content)


def plist_answer(body, status_code=200):
    response = FakeResponse(status_code)
    response.content = plistlib.dumps(body)
    return response


class SmsCodeTests(unittest.TestCase):
    """Apple checks SMS codes at another address, with the phone that was asked."""

    def send(self, response, **request):
        with mock.patch.object(helper, 'requests') as requests:
            requests.request.return_value = response
            result = helper.handle_command({
                'command': '2fa_validate', 'adsid': 'id', 'idms_token': 'token', 'anisette': ANISETTE, 'code': '123456', **request,
            })
        return result, requests

    def test_sends_the_code_and_phone_to_the_sms_address(self):
        result, requests = self.send(FakeResponse(), phone_id=7)

        self.assertEqual(result, {'error': False, 'validated': True, 'answer': 'HTTP 200, page'})
        self.assertEqual(requests.request.call_args.args, ('POST', 'https://gsa.apple.com/auth/verify/phone/securitycode'))
        self.assertEqual(requests.request.call_args.kwargs['json'],
                         {'phoneNumber': {'id': 7}, 'mode': 'sms', 'securityCode': {'code': '123456'}})
        headers = requests.request.call_args.kwargs['headers']
        self.assertNotIn('Content-Type', headers)
        self.assertEqual(headers['Accept'], 'application/json')

    def test_reports_the_reason_apple_gives(self):
        body = {'service_errors': [{'code': '-21669', 'message': 'Incorrect verification code.'}]}
        result, _ = self.send(FakeResponse(401, body), phone_id=1)

        self.assertEqual(result, {'error': True, 'error_code': -21669, 'error_message': 'Incorrect verification code.', 'http_status': 401})

    def test_reports_the_status_when_apple_gives_no_reason(self):
        result, _ = self.send(FakeResponse(503), phone_id=1)

        self.assertEqual(result, {'error': True, 'error_code': 503, 'error_message': 'HTTP 503', 'http_status': 503})

    def test_trusted_device_codes_keep_their_own_address(self):
        with mock.patch.object(helper, 'requests') as requests:
            requests.request.return_value = plist_answer({'ec': 0})
            result = helper.handle_command({'command': '2fa_validate', 'adsid': 'id', 'idms_token': 'token', 'anisette': ANISETTE, 'code': '123456'})
        self.assertEqual(result, {'error': False, 'validated': True, 'answer': 'HTTP 200, plist with ec'})
        self.assertEqual(requests.request.call_args.args, ('GET', 'https://gsa.apple.com/grandslam/GsService2/validate'))

    def test_a_trusted_device_code_counts_only_when_apple_says_so(self):
        unclear = [plist_answer({}), plist_answer({'status': 'fine'}), plist_answer({'ec': True}), FakeResponse(), FakeResponse(200, {'valid': True})]
        for response, code in [(plist_answer({'ec': -21669, 'em': 'Incorrect code'}), -21669), (FakeResponse(503), 503), *((answer, helper.NO_ANSWER) for answer in unclear)]:
            with mock.patch.object(helper, 'requests') as requests:
                requests.request.return_value = response
                result = helper.handle_command({'command': '2fa_validate', 'adsid': 'id', 'idms_token': 'token', 'anisette': ANISETTE, 'code': '123456'})
            self.assertEqual((result['error'], result['error_code']), (True, code))


class DeviceCodeRequestTests(unittest.TestCase):
    """A code for the trusted devices is only called sent when Apple took the request."""

    def ask(self, response=None, failure=None):
        with mock.patch.object(helper, 'requests') as requests:
            requests.request.return_value = response
            requests.request.side_effect = failure
            return helper.handle_command({'command': '2fa_trigger', 'adsid': 'id', 'idms_token': 'token', 'anisette': ANISETTE})

    def test_sent(self):
        empty = FakeResponse()
        empty.content = b''
        for response, looks in [(FakeResponse(), 'page'), (empty, 'nothing'), (plist_answer({'ec': 0}), 'plist with ec')]:
            self.assertEqual(self.ask(response), {'error': False, 'triggered': True, 'answer': f'HTTP 200, {looks}'})

    def test_refused(self):
        body = {'service_errors': [{'code': '-22981', 'message': 'Too many codes have been sent. Try again later.'}]}
        self.assertEqual(self.ask(FakeResponse(423, body)), {'error': True, 'error_code': -22981, 'error_message': 'Too many codes have been sent. Try again later.', 'http_status': 423})
        self.assertEqual(self.ask(FakeResponse(429)), {'error': True, 'error_code': 429, 'error_message': 'HTTP 429', 'http_status': 429})
        self.assertEqual(self.ask(plist_answer({'ec': -20101, 'em': 'No'})), {'error': True, 'error_code': -20101, 'error_message': 'No', 'http_status': 200})

    def test_not_reached(self):
        self.assertEqual(self.ask(FakeResponse(503))['error_code'], 503)
        self.assertEqual(self.ask(failure=OSError('no connection')), {'error': True, 'error_code': -6, 'error_message': 'no connection'})


class SmsRequestTests(unittest.TestCase):
    def ask(self, response):
        with mock.patch.object(helper, 'requests') as requests:
            requests.request.return_value = response
            return helper.handle_command({'command': 'sms_2fa', 'adsid': 'id', 'idms_token': 'token', 'anisette': ANISETTE, 'phone_id': 7}), requests

    def test_asks_for_the_chosen_phone(self):
        result, requests = self.ask(FakeResponse())

        self.assertEqual(result, {'error': False, 'sent': True, 'answer': 'HTTP 200, page'})
        self.assertEqual(requests.request.call_args.kwargs['json'], {'phoneNumber': {'id': 7}, 'mode': 'sms'})
        self.assertEqual(requests.request.call_args.kwargs['headers']['Accept'], 'application/json')

    def test_reports_the_reason_apple_gives(self):
        body = {'service_errors': [{'code': '-22981', 'message': 'Too many codes have been sent. Try again later.'}]}
        result, _ = self.ask(FakeResponse(423, body))

        self.assertEqual(result, {'error': True, 'error_code': -22981, 'error_message': 'Too many codes have been sent. Try again later.', 'http_status': 423})

    def test_reports_the_status_when_apple_gives_no_reason(self):
        result, _ = self.ask(FakeResponse(503))

        self.assertEqual(result, {'error': True, 'error_code': 503, 'error_message': 'HTTP 503', 'http_status': 503})


class PackagedProgramTests(unittest.TestCase):
    """The packaged program reports the same errors as the script."""

    def run_entry(self, text, handle_command):
        output = io.StringIO()
        with mock.patch.object(helper, 'handle_command', handle_command), \
                mock.patch.object(entry, 'load_gsa_helper_module', return_value=helper), \
                mock.patch.object(sys, 'stdin', io.TextIOWrapper(io.BytesIO(text.encode('utf-8')), encoding='cp1252')), \
                mock.patch.object(sys, 'stdout', output):
            try:
                entry.run_gsa_auth()
            except SystemExit:
                pass
        return json.loads(output.getvalue())

    def test_passes_on_the_real_error(self):
        def fail(_request):
            raise RuntimeError('GSA returned HTTP 503 (text/html)')

        result = self.run_entry('{"command": "auth"}', fail)
        self.assertEqual(result, {'error': True, 'error_code': -999, 'error_message': 'GSA returned HTTP 503 (text/html)'})

    def test_starts_on_windows_without_the_driver_for_tunnels(self):
        with mock.patch.dict(sys.modules), mock.patch.object(sys, 'platform', 'win32'):
            sys.modules.pop('pytun_pmd3', None)
            entry.leave_out_the_tunnel_driver()
            from pytun_pmd3 import TunTapDevice
            self.assertIsNone(TunTapDevice)

    def test_a_password_with_an_accent_stays_the_same_on_windows(self):
        asked = []
        self.run_entry('{"command": "auth", "password": "pässwörd 你"}', lambda request: asked.append(request) or {})
        self.assertEqual(asked[0]['password'], 'pässwörd 你')

    def test_says_what_is_wrong_with_the_request(self):
        result = self.run_entry('not json', lambda _request: {})
        self.assertEqual(result['error_code'], -100)
        self.assertIn('Invalid JSON input', result['error_message'])
