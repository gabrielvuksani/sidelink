import importlib.util
import io
import json
import plistlib
from pathlib import Path
import sys
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('gsa_auth_helper', ROOT / 'scripts/gsa-auth-helper.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

entry_spec = importlib.util.spec_from_file_location('sidelink_entry', ROOT / 'python-bundle/entry.py')
entry = importlib.util.module_from_spec(entry_spec)
entry_spec.loader.exec_module(entry)


class ClientInfoTests(unittest.TestCase):
    def test_normalizes_macos_platform_and_preserves_device_and_build(self):
        client_info = '<MacBookPro13,2> <macOS;13.1;22C65> <com.apple.AuthKit/1 (com.apple.akd/1.0)>'
        expected = '<MacBookPro13,2> <Mac OS X;13.1;22C65> <com.apple.AuthKit/1 (com.apple.akd/1.0)>'

        self.assertEqual(helper.get_client_info({'X-MMe-Client-Info': client_info}), expected)

    def test_preserves_other_platforms_and_normalizes_xcode_client(self):
        client_info = '<PC> <Windows;10.0;19045> <com.apple.AuthKit/1 (com.apple.dt.Xcode/3594.4.19)>'
        expected = '<PC> <Windows;10.0;19045> <com.apple.AuthKit/1 (com.apple.akd/1.0)>'

        self.assertEqual(helper.get_client_info({'X-MMe-Client-Info': client_info}), expected)

    def test_two_factor_requests_use_the_same_normalized_header(self):
        client_info = '<MacBookPro13,2> <macOS;13.1;22C65> <com.apple.AuthKit/1 (com.apple.akd/1.0)>'
        anisette = {'X-MMe-Client-Info': client_info}

        self.assertEqual(
            helper.build_2fa_headers('test-identity-token', anisette)['X-MMe-Client-Info'],
            '<MacBookPro13,2> <Mac OS X;13.1;22C65> <com.apple.AuthKit/1 (com.apple.akd/1.0)>',
        )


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
            requests.post.return_value = response
            result = helper.handle_command({
                'command': '2fa_validate', 'adsid': 'id', 'idms_token': 'token', 'anisette': {}, 'code': '123456', **request,
            })
        return result, requests

    def test_sends_the_code_and_phone_to_the_sms_address(self):
        result, requests = self.send(FakeResponse(), phone_id=7)

        self.assertEqual(result, {'error': False, 'validated': True})
        requests.get.assert_not_called()
        self.assertEqual(requests.post.call_args.args, ('https://gsa.apple.com/auth/verify/phone/securitycode',))
        self.assertEqual(requests.post.call_args.kwargs['json'],
                         {'phoneNumber': {'id': 7}, 'mode': 'sms', 'securityCode': {'code': '123456'}})
        headers = requests.post.call_args.kwargs['headers']
        self.assertNotIn('Content-Type', headers)
        self.assertEqual(headers['Accept'], 'application/json')

    def test_reports_the_reason_apple_gives(self):
        body = {'service_errors': [{'code': '-21669', 'message': 'Incorrect verification code.'}]}
        result, _ = self.send(FakeResponse(401, body), phone_id=1)

        self.assertEqual(result, {'error': True, 'error_code': -21669, 'error_message': 'Incorrect verification code.'})

    def test_reports_the_status_when_apple_gives_no_reason(self):
        result, _ = self.send(FakeResponse(503), phone_id=1)

        self.assertEqual(result, {'error': True, 'error_code': 503, 'error_message': 'HTTP 503'})

    def test_trusted_device_codes_keep_their_own_address(self):
        with mock.patch.object(helper, 'requests') as requests:
            requests.get.return_value = plist_answer({'ec': 0})
            result = helper.handle_command({'command': '2fa_validate', 'adsid': 'id', 'idms_token': 'token', 'anisette': {}, 'code': '123456'})
        self.assertEqual(result, {'error': False, 'validated': True})
        requests.post.assert_not_called()
        self.assertEqual(requests.get.call_args.args, ('https://gsa.apple.com/grandslam/GsService2/validate',))


    def test_a_trusted_device_code_counts_only_when_apple_says_so(self):
        for response, code in [(plist_answer({'ec': -21669, 'em': 'Incorrect code'}), -21669), (FakeResponse(), -6), (FakeResponse(503), 503)]:
            with mock.patch.object(helper, 'requests') as requests:
                requests.get.return_value = response
                result = helper.handle_command({'command': '2fa_validate', 'adsid': 'id', 'idms_token': 'token', 'anisette': {}, 'code': '123456'})
            self.assertEqual((result['error'], result['error_code']), (True, code))


class DeviceCodeRequestTests(unittest.TestCase):
    """A code for the trusted devices is only called sent when Apple took the request."""

    def ask(self, response=None, failure=None):
        with mock.patch.object(helper, 'requests') as requests:
            requests.get.return_value = response
            requests.get.side_effect = failure
            return helper.handle_command({'command': '2fa_trigger', 'adsid': 'id', 'idms_token': 'token', 'anisette': {}})

    def test_sent(self):
        empty = FakeResponse()
        empty.content = b''
        for response in [FakeResponse(), empty, plist_answer({'ec': 0})]:
            self.assertEqual(self.ask(response), {'error': False, 'triggered': True})

    def test_refused(self):
        body = {'service_errors': [{'code': '-22981', 'message': 'Too many codes have been sent. Try again later.'}]}
        self.assertEqual(self.ask(FakeResponse(423, body)), {'error': True, 'error_code': -22981, 'error_message': 'Too many codes have been sent. Try again later.'})
        self.assertEqual(self.ask(FakeResponse(429)), {'error': True, 'error_code': 429, 'error_message': 'HTTP 429'})
        self.assertEqual(self.ask(plist_answer({'ec': -20101, 'em': 'No'})), {'error': True, 'error_code': -20101, 'error_message': 'No'})

    def test_not_reached(self):
        self.assertEqual(self.ask(FakeResponse(503))['error_code'], 503)
        self.assertEqual(self.ask(failure=OSError('no connection')), {'error': True, 'error_code': -6, 'error_message': 'no connection'})


class SmsRequestTests(unittest.TestCase):
    def ask(self, response):
        with mock.patch.object(helper, 'requests') as requests:
            requests.put.return_value = response
            return helper.handle_command({'command': 'sms_2fa', 'adsid': 'id', 'idms_token': 'token', 'anisette': {}, 'phone_id': 7}), requests

    def test_asks_for_the_chosen_phone(self):
        result, requests = self.ask(FakeResponse())

        self.assertEqual(result, {'error': False, 'sent': True})
        self.assertEqual(requests.put.call_args.kwargs['json'], {'phoneNumber': {'id': 7}, 'mode': 'sms'})
        self.assertEqual(requests.put.call_args.kwargs['headers']['Accept'], 'application/json')

    def test_reports_the_reason_apple_gives(self):
        body = {'service_errors': [{'code': '-22981', 'message': 'Too many codes have been sent. Try again later.'}]}
        result, _ = self.ask(FakeResponse(423, body))

        self.assertEqual(result, {'error': True, 'error_code': -22981, 'error_message': 'Too many codes have been sent. Try again later.'})

    def test_reports_the_status_when_apple_gives_no_reason(self):
        result, _ = self.ask(FakeResponse(503))

        self.assertEqual(result, {'error': True, 'error_code': 503, 'error_message': 'HTTP 503'})


class PackagedProgramTests(unittest.TestCase):
    """The packaged program reports the same errors as the script."""

    def run_entry(self, text, handle_command):
        output = io.StringIO()
        with mock.patch.object(helper, 'handle_command', handle_command), \
                mock.patch.object(entry, 'load_gsa_helper_module', return_value=helper), \
                mock.patch.object(sys, 'stdin', io.StringIO(text)), mock.patch.object(sys, 'stdout', output):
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

    def test_says_what_is_wrong_with_the_request(self):
        result = self.run_entry('not json', lambda _request: {})
        self.assertEqual(result['error_code'], -100)
        self.assertIn('Invalid JSON input', result['error_message'])
