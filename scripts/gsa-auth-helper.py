#!/usr/bin/env python3
"""
Apple Grand Slam Authentication (GSA) helper for SideLink.

Performs Apple GSA SRP-6a authentication using the proven Python `srp`
library. Called from Node.js TypeScript code.

Based on the working implementation from:
  github.com/nythepegasus/grandslam (forked from JJTech0130/grandslam)

Usage:
  echo '{"command":"auth","username":"...","password":"...","anisette":{...}}' | python3 scripts/gsa-auth-helper.py
  echo '{"command":"2fa_validate","adsid":"...","idms_token":"...","code":"123456","anisette":{...}}' | python3 scripts/gsa-auth-helper.py
  echo '{"command":"app_tokens","adsid":"...","idms_token":"...","sk":"(base64)","c":"(base64)","anisette":{...}}' | python3 scripts/gsa-auth-helper.py

Input:  JSON on stdin
Output: JSON on stdout
"""

import json
import sys
import hashlib
import hmac as hmac_mod
import uuid
import plistlib as plist
from base64 import b64encode, b64decode
from datetime import datetime, timezone

import requests
from requests.exceptions import ConnectionError as NoConnection, ConnectTimeout, ProxyError, SSLError
from urllib3.exceptions import NewConnectionError
import srp._pysrp as srp
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives import padding

# Use the OS trust store so Apple Root CA is trusted on macOS
try:
    import truststore
    truststore.inject_into_ssl()
except ImportError:
    pass  # Fall back to default certifi/openssl certs

# Apple's GSA endpoints use standard publicly-trusted certificates.
# No need to disable certificate verification.

# ─── Configure SRP library for Apple compatibility ───────────────────
srp.rfc5054_enable()
srp.no_username_in_x()

# ─── Constants ───────────────────────────────────────────────────────
GSA_ENDPOINT = "https://gsa.apple.com/grandslam/GsService2"
GSA_VERIFY_TRUSTED = "https://gsa.apple.com/auth/verify/trusteddevice"
GSA_VALIDATE = "https://gsa.apple.com/grandslam/GsService2/validate"
GSA_VERIFY_PHONE = "https://gsa.apple.com/auth/verify/phone/"
GSA_VERIFY_PHONE_CODE = "https://gsa.apple.com/auth/verify/phone/securitycode"

PLIST_HEADER = b"""\
<?xml version='1.0' encoding='UTF-8'?>
<!DOCTYPE plist PUBLIC '-//Apple//DTD PLIST 1.0//EN' 'http://www.apple.com/DTDs/PropertyList-1.0.dtd'>
"""


# ─── Anisette / CPD Helpers ─────────────────────────────────────────

# SideLink says who asks, in src/server/apple/apple-client.ts, and Apple wants the same in every request.
CLIENT_HEADERS = (
    "X-MMe-Client-Info", "User-Agent", "X-Apple-I-SRL-NO", "X-Apple-Client-App-Name",
    "X-Apple-I-Client-Bundle-Id", "X-Xcode-Version", "X-Apple-App-Info",
)
MACHINE_HEADERS = ("X-Mme-Device-Id", "X-Apple-I-MD", "X-Apple-I-MD-M")


def client_headers(anisette: dict) -> dict:
    # Apple answers only a few requests on one connection, and then refuses.
    return {**{name: anisette[name] for name in CLIENT_HEADERS}, "Connection": "close"}


def build_cpd(anisette: dict) -> dict:
    """What Apple wants to know about the computer. It compares this with the identity, so nothing more is in it."""
    return {
        "bootstrap": True,
        "icscrec": True,
        "pbe": False,
        "prkgen": True,
        "svct": "iCloud",
        "loc": "en_US",
        # Without the name of an app Apple refuses every sign-in with -20970.
        "capp": anisette["X-Apple-Client-App-Name"],
        **{name: anisette[name] for name in MACHINE_HEADERS},
    }


def _normalize_phone_id(value) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    return None


def extract_trusted_phone_numbers(*sources) -> list[dict]:
    """Best-effort normalization of trusted phone numbers from Apple responses."""
    trusted_numbers = []
    seen = set()

    for source in sources:
        if not isinstance(source, dict):
            continue

        for key in ("trustedPhoneNumbers", "trustedPhoneNumber", "phoneNumbers", "phoneNumber", "phones"):
            raw_numbers = source.get(key)
            if raw_numbers is None:
                continue

            entries = raw_numbers if isinstance(raw_numbers, list) else [raw_numbers]
            for entry in entries:
                if not isinstance(entry, dict):
                    continue

                phone_id = _normalize_phone_id(
                    entry.get("id")
                    or entry.get("phoneNumberId")
                    or entry.get("numberId")
                )
                number = (
                    entry.get("numberWithDialCode")
                    or entry.get("obfuscatedNumber")
                    or entry.get("number")
                    or entry.get("formattedNumber")
                )

                if phone_id is None or not isinstance(number, str) or not number.strip():
                    continue

                normalized = {"id": phone_id, "numberWithDialCode": number.strip()}
                dedupe_key = (normalized["id"], normalized["numberWithDialCode"])
                if dedupe_key in seen:
                    continue

                seen.add(dedupe_key)
                trusted_numbers.append(normalized)

    return trusted_numbers


# ─── GSA Request ─────────────────────────────────────────────────────

# SideLink counts what may have reached Apple. This number says that nothing did.
NOT_SENT = -7
# Nothing came back, or nothing that can be read. That says nothing about a password or a code.
NO_ANSWER = -6
UNREADABLE = (NO_ANSWER, "Apple's answer could not be read")
LOCKED = -20209


class No(Exception):
    """Apple said no, or nothing clear. `told` is all there is to know about it, always with the HTTP status when there was one."""

    def __init__(self, code: int, message: str, http_status: int | None = None):
        super().__init__(message)
        self.told = {"error": True, "error_code": code, "error_message": message}
        if http_status is not None:
            self.told["http_status"] = http_status


def was_sent(error: Exception) -> bool:
    return not isinstance(error, (ConnectTimeout, ProxyError, SSLError)) \
        and not isinstance(getattr(error.args[0] if error.args else None, "reason", None), NewConnectionError)


def ask(method: str, url: str, headers: dict, timeout: int, **body):
    """The one way to Apple. Gives back what Apple sent when that is no refusal, and raises `No` for everything else."""
    try:
        resp = requests.request(method, url, headers=headers, timeout=timeout, stream=True, **body)
    except Exception as error:
        raise No(NO_ANSWER, str(error)) if was_sent(error) else No(NOT_SENT, "no connection to Apple")
    try:
        resp.content
    except Exception as error:
        # The status came before the rest broke off, and it counts.
        raise No(NO_ANSWER, str(error), resp.status_code) if resp.ok else No(resp.status_code, f"HTTP {resp.status_code}", resp.status_code)
    refused = refusal(resp)
    if refused:
        raise No(*refused, resp.status_code)
    return resp


def gsa_request(parameters: dict, anisette: dict) -> dict:
    """Send a GSA request in plist format and return the Response dict."""
    body = {
        "Header": {"Version": "1.0.1"},
        "Request": {
            "cpd": build_cpd(anisette),
        },
    }
    body["Request"].update(parameters)

    headers = {
        "Content-Type": "text/x-xml-plist",
        "Accept": "text/x-xml-plist",
        **client_headers(anisette),
    }

    try:
        resp = ask("POST", GSA_ENDPOINT, headers, 30, data=plist.dumps(body))
        response = (read_plist(resp) or {}).get("Response")
        if not isinstance(response, dict):
            raise No(*UNREADABLE, resp.status_code)
        return response
    except No as no:
        no.told["step"] = parameters["o"]
        raise


def refusal(resp) -> tuple[int, str] | None:
    """
    Why Apple said no, or None. It can write that into an answer with status 200, and then
    the number counts, also without words. Raises nothing, whatever Apple sent.
    """
    reason = reason_in(read_plist(resp)) or reason_in(read_json(resp))
    if not resp.ok and reason in (None, UNREADABLE):
        # Apple's front door answers with a page. Its status is all there is to say.
        return resp.status_code, f"HTTP {resp.status_code}"
    return reason


def reason_in(body: dict | None) -> tuple[int, str] | None:
    """The number and the words of a no. Of several a lock counts first, and something that cannot be read last."""
    if body is None:
        return None
    errors = body.get("service_errors") or []
    reasons = [reason_at(error, "code", "message") for error in (errors if isinstance(errors, list) else [errors])] + [reason_at(status_in(body), "ec", "em")]
    return min(filter(None, reasons), key=lambda reason: (reason[0] != LOCKED, reason == UNREADABLE), default=None)


def reason_at(place, number: str, words: str) -> tuple[int, str] | None:
    """Something that looks like a no and cannot be read is no yes either."""
    if not isinstance(place, dict):
        return UNREADABLE
    if number not in place:
        # A status says nothing when all is well. An error has a number, or at least words.
        return UNREADABLE if number == "code" or place.get(words) else None
    code = as_number(place[number])
    if code is None:
        return UNREADABLE
    return (code, str(place.get(words) or "Apple gave no reason")) if code else None


def status_in(body: dict):
    """A sign-in has it inside, a code has it at the top."""
    response = body.get("Response", body)
    return response.get("Status", response) if isinstance(response, dict) else response


def as_number(value) -> int | None:
    """Apple writes its numbers as numbers and as text. A part of one is none."""
    if isinstance(value, bool) or isinstance(value, float) and not value.is_integer():
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def read_plist(resp) -> dict | None:
    """What Apple sent, or None when it is not a plist."""
    try:
        body = plist.loads(resp.content)
    except Exception:
        return None
    return body if isinstance(body, dict) else None


def read_json(resp) -> dict | None:
    try:
        body = resp.json()
    except Exception:
        return None
    return body if isinstance(body, dict) else None


def describe(resp) -> str:
    """What kind of answer it was and the names in it, never a value. Nobody has seen yet how Apple says yes to a code."""
    for kind, body in (("plist", read_plist(resp)), ("JSON", read_json(resp))):
        if body is not None:
            return f"HTTP {resp.status_code}, {kind}" + (f" with {', '.join(sorted(map(str, body)))}" if body else "")
    return f"HTTP {resp.status_code}, {'page' if resp.content else 'nothing'}"


# ─── Password Encryption ────────────────────────────────────────────

def encrypt_password(password: str, salt: bytes, iterations: int, protocol: str = "s2k") -> bytes:
    """
    Derive password key using Apple's PBKDF2 variant.
    - s2k:    PBKDF2(SHA256(password_raw), salt, iterations, 32)
    - s2k_fo: PBKDF2(hex(SHA256(password_raw)), salt, iterations, 32)
    """
    p = hashlib.sha256(password.encode("utf-8")).digest()
    if protocol == "s2k_fo":
        # For s2k_fo, use the hex encoding of the hash
        p = hashlib.sha256(password.encode("utf-8")).hexdigest().encode("ascii")
    return hashlib.pbkdf2_hmac("sha256", p, salt, iterations, dklen=32)


# ─── Session Key / Decryption ───────────────────────────────────────

def create_session_key(session_key: bytes, name: str) -> bytes:
    """Derive a named key from the SRP session key using HMAC-SHA256."""
    return hmac_mod.new(session_key, name.encode(), hashlib.sha256).digest()


def decrypt_cbc(session_key: bytes, data: bytes) -> bytes:
    """Decrypt SPD using AES-256-CBC with session-derived key/IV."""
    extra_data_key = create_session_key(session_key, "extra data key:")
    extra_data_iv = create_session_key(session_key, "extra data iv:")[:16]

    cipher = Cipher(algorithms.AES(extra_data_key), modes.CBC(extra_data_iv))
    decryptor = cipher.decryptor()
    data = decryptor.update(data) + decryptor.finalize()

    # Remove PKCS#7 padding
    padder = padding.PKCS7(128).unpadder()
    return padder.update(data) + padder.finalize()


def decrypt_gcm(sk: bytes, data: bytes) -> bytes:
    """
    Decrypt app token data using AES-256-GCM.
    Format: header(3) + IV(16) + ciphertext + tag(16)
    """
    if len(data) < 35:
        raise ValueError("Encrypted token data too short")

    header = data[:3]  # "XYZ"
    iv = data[3:19]
    tag = data[-16:]
    ciphertext = data[19:-16]

    cipher = Cipher(algorithms.AES(sk), modes.GCM(iv, tag))
    decryptor = cipher.decryptor()
    decryptor.authenticate_additional_data(header)
    return decryptor.update(ciphertext) + decryptor.finalize()


# ─── Main Auth Flow ─────────────────────────────────────────────────

def authenticate(username: str, password: str, anisette: dict) -> dict:
    """
    Perform full GSA SRP-6a authentication.
    Returns dict with: adsid, idms_token, sk (base64), c (base64), auth_type
    """
    # Create SRP user - password is set later after we get the salt
    usr = srp.User(username, bytes(), hash_alg=srp.SHA256, ng_type=srp.NG_2048)
    _, A = usr.start_authentication()

    # ── Step 1: SRP Init ──────────────────────────────────────────
    r = gsa_request(
        {
            "A2k": A,
            "ps": ["s2k", "s2k_fo"],
            "u": username,
            "o": "init",
        },
        anisette,
    )

    protocol = r.get("sp", "s2k")
    salt = r["s"]
    iterations = r["i"]
    B = r["B"]

    # ── Step 2: Compute password and SRP proof ────────────────────
    # Set the password on the SRP user (Apple-specific PBKDF2 derivation)
    usr.p = encrypt_password(password, salt, iterations, protocol)

    # Process the server's challenge to get our proof M1
    M = usr.process_challenge(salt, B)
    if M is None:
        return {"error": True, "error_code": -1, "error_message": "SideLink could not use Apple's answer to the password"}

    # ── Step 3: SRP Complete ──────────────────────────────────────
    r = gsa_request(
        {
            "c": r["c"],
            "M1": M,
            "u": username,
            "o": "complete",
        },
        anisette,
    )

    # Verify server's proof
    usr.verify_session(r["M2"])
    if not usr.authenticated():
        return {"error": True, "error_code": -2, "error_message": "SideLink could not make sure that the answer came from Apple"}

    # ── Step 4: Decrypt SPD ───────────────────────────────────────
    session_key = usr.get_session_key()
    spd_data = decrypt_cbc(session_key, r["spd"])
    spd = plist.loads(PLIST_HEADER + spd_data)

    adsid = spd.get("adsid", "")
    idms_token = spd.get("GsIdmsToken", "")
    sk = spd.get("sk")
    c = spd.get("c")

    # Check auth type
    auth_type = ""
    status = r.get("Status", {}) if isinstance(r.get("Status"), dict) else {}
    if "au" in status:
        auth_type = status["au"]

    trusted_phone_numbers = extract_trusted_phone_numbers(r, status, spd)

    result = {
        "error": False,
        "adsid": adsid,
        "idms_token": idms_token,
        "auth_type": auth_type,
    }

    if trusted_phone_numbers:
        result["trusted_phone_numbers"] = trusted_phone_numbers

    # Include sk and c as base64 if present
    if sk is not None:
        result["sk"] = b64encode(bytes(sk)).decode("ascii")
    if c is not None:
        result["c"] = b64encode(bytes(c)).decode("ascii")

    return result


# ─── 2FA Functions ───────────────────────────────────────────────────

def build_2fa_headers(identity_token: str, anisette: dict) -> dict:
    """Build headers for 2FA requests."""
    return {
        "Content-Type": "text/x-xml-plist",
        "Accept": "text/x-xml-plist",
        **client_headers(anisette),
        **{name: anisette[name] for name in MACHINE_HEADERS},
        "X-Apple-I-MD-RINFO": anisette["X-Apple-I-MD-RINFO"],
        "X-Apple-Identity-Token": identity_token,
    }


def trigger_2fa_push(adsid: str, idms_token: str, anisette: dict) -> dict:
    """Trigger 2FA push notification to trusted devices."""
    identity_token = b64encode(f"{adsid}:{idms_token}".encode()).decode()
    headers = build_2fa_headers(identity_token, anisette)

    resp = ask("GET", GSA_VERIFY_TRUSTED, headers, 10)
    # Nobody has seen what Apple sends with its yes, so any body will do.
    return {"error": False, "triggered": True, "answer": describe(resp)}


def build_sms_headers(adsid: str, idms_token: str, anisette: dict) -> dict:
    """SMS requests carry JSON, so requests sets the content type itself."""
    headers = build_2fa_headers(b64encode(f"{adsid}:{idms_token}".encode()).decode(), anisette)
    del headers["Content-Type"], headers["Accept"]
    return headers


def validate_sms_code(adsid: str, idms_token: str, phone_id: int, code: str, anisette: dict) -> dict:
    """Check a code Apple sent by SMS. It is only valid for the phone that was asked."""
    headers = {**build_sms_headers(adsid, idms_token, anisette), "Accept": "application/json"}
    body = {"phoneNumber": {"id": phone_id}, "mode": "sms", "securityCode": {"code": code}}

    resp = ask("POST", GSA_VERIFY_PHONE_CODE, headers, 10, json=body)
    # Here too. To call an unknown yes a no would keep everybody out who gets codes by SMS.
    return {"error": False, "validated": True, "answer": describe(resp)}


def validate_2fa_code(adsid: str, idms_token: str, code: str, anisette: dict) -> dict:
    """Validate a code from a trusted device with Apple."""
    identity_token = b64encode(f"{adsid}:{idms_token}".encode()).decode()
    headers = build_2fa_headers(identity_token, anisette)
    headers["security-code"] = code

    resp = ask("GET", GSA_VALIDATE, headers, 10)
    # Apple's yes is the number 0. github.com/nythepegasus/grandslam wants to see it as well.
    status = status_in(read_plist(resp) or {})
    if "ec" not in status:
        raise No(NO_ANSWER, "Apple did not say whether the code is right", resp.status_code)
    return {"error": False, "validated": True, "answer": describe(resp)}


def fetch_app_tokens(adsid: str, idms_token: str, sk_b64: str, c_b64: str, anisette: dict) -> dict:
    """Fetch and decrypt app tokens."""
    sk = b64decode(sk_b64)
    c = b64decode(c_b64)

    apps = ["com.apple.gs.xcode.auth"]

    # Compute checksum: HMAC-SHA256(sk, "apptokens" + adsid + app1 + ...)
    h = hmac_mod.new(sk, digestmod=hashlib.sha256)
    h.update(b"apptokens")
    h.update(adsid.encode("utf-8"))
    for app in apps:
        h.update(app.encode("utf-8"))
    checksum = h.digest()

    r = gsa_request(
        {
            "u": adsid,
            "app": apps,
            "c": c,
            "t": idms_token,
            "checksum": checksum,
            "o": "apptokens",
        },
        anisette,
    )

    encrypted_token = r.get("et")
    if not encrypted_token:
        return {"error": True, "error_code": -3, "error_message": "Apple's answer had no token"}

    try:
        decrypted = decrypt_gcm(sk, bytes(encrypted_token))
        # plistlib needs XML header if the decrypted data doesn't have one
        if not decrypted.startswith(b"<?xml"):
            decrypted = PLIST_HEADER + decrypted
        token_plist = plist.loads(decrypted)
        tokens = token_plist.get("t", {})
        xcode_auth = tokens.get("com.apple.gs.xcode.auth", {})
        token = xcode_auth.get("token", "")
        if not token:
            return {"error": True, "error_code": -4, "error_message": f"Apple's answer had no token for Xcode, only for: {list(tokens.keys())}"}
        return {"error": False, "token": token}
    except Exception as e:
        # Do NOT print the full traceback to stderr: it can include decoded
        # session-key bytes via frame locals. Route diagnostics to the logger
        # (DEBUG level) and return a sanitised error to the Node caller.
        import logging
        logging.debug("Token decryption failed", exc_info=True)
        return {"error": True, "error_code": -5, "error_message": f"Apple's token could not be read: {str(e)}"}


# ─── Request SMS 2FA ─────────────────────────────────────────────────

def request_sms_2fa(adsid: str, idms_token: str, phone_id: int, anisette: dict) -> dict:
    """Request SMS 2FA code to be sent."""
    headers = {**build_sms_headers(adsid, idms_token, anisette), "Accept": "application/json"}
    body = {"phoneNumber": {"id": phone_id}, "mode": "sms"}

    resp = ask("PUT", GSA_VERIFY_PHONE, headers, 10, json=body)
    return {"error": False, "sent": True, "answer": describe(resp)}


# ─── Main Entry Point ───────────────────────────────────────────────

def handle_command(req: dict) -> dict:
    try:
        return run_command(req)
    except No as no:
        return no.told


def run_command(req: dict) -> dict:
    command = req.get("command", "")
    anisette = req.get("anisette", {})

    if command == "__self_check__":
        return {"ok": True}
    if command == "auth":
        return authenticate(req["username"], req["password"], anisette)
    if command == "2fa_trigger":
        return trigger_2fa_push(req["adsid"], req["idms_token"], anisette)
    if command == "2fa_validate" and req.get("phone_id") is not None:
        return validate_sms_code(req["adsid"], req["idms_token"], req["phone_id"], req["code"], anisette)
    if command == "2fa_validate":
        return validate_2fa_code(req["adsid"], req["idms_token"], req["code"], anisette)
    if command == "app_tokens":
        return fetch_app_tokens(req["adsid"], req["idms_token"], req["sk"], req["c"], anisette)
    if command == "sms_2fa":
        return request_sms_2fa(req["adsid"], req["idms_token"], req["phone_id"], anisette)
    return {"error": True, "error_code": -101, "error_message": f"Unknown command: {command}"}

def main():
    try:
        # As bytes, because Windows would read the text in its own old alphabet.
        # A right password with an accent would then reach Apple as a wrong one.
        req = json.loads(sys.stdin.buffer.read())
    except (json.JSONDecodeError, Exception) as e:
        print(json.dumps({"error": True, "error_code": -100, "error_message": f"Invalid JSON input: {str(e)}"}))
        sys.exit(1)

    try:
        result = handle_command(req)
    except Exception as e:
        result = {"error": True, "error_code": -999, "error_message": str(e)}

    print(json.dumps(result))


if __name__ == "__main__":
    main()
