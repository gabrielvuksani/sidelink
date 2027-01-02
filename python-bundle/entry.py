#!/usr/bin/env python3
"""
The entry point of sidelink-python, the bundled program for Apple sign-in and
for talking to phones. Its --command says which. The machine identity comes from
a program of its own, see programs.py.

PyInstaller makes a program of this, so nobody has to install Python.

Usage:
  sidelink-python --command gsa-auth      < request.json
  sidelink-python --command pmd3 usbmux list
  sidelink-python --command check
  sidelink-python --command version
"""

import sys
import json
import argparse
import importlib
import importlib.util
import os
import types
import warnings

warnings.filterwarnings(
    'ignore',
    message='Unable to find acceptable character detection dependency.*',
)
# requests knows chardet only up to version 5. The newer one that comes along works too.
warnings.filterwarnings('ignore', message="urllib3 .* doesn't match a supported version!")

def leave_out_the_tunnel_driver():
    """
    On Windows pymobiledevice3 loads a network driver, wintun.dll, before it does
    anything else. It is for tunnels, which SideLink never opens, and it has terms
    of its own. So the program comes without it.
    """
    if sys.platform == 'win32':
        sys.modules['pytun_pmd3'] = types.ModuleType('pytun_pmd3')
        sys.modules['pytun_pmd3'].TunTapDevice = None


def load_helper_module(module_name, filename, asset_directory):
    """Load a bundled helper script in both frozen and development modes."""
    try:
        return importlib.import_module(module_name)
    except ImportError:
        pass

    search_roots = []
    current_dir = os.path.dirname(os.path.abspath(__file__))
    search_roots.append(current_dir)

    meipass = getattr(sys, '_MEIPASS', None)
    if meipass:
        search_roots.append(meipass)

    search_roots.extend([
        os.path.dirname(current_dir),
        os.path.join(os.path.dirname(current_dir), 'python-bundle'),
    ])

    candidate_paths = []
    seen = set()
    for root in search_roots:
        if not root:
            continue
        for candidate in [
            os.path.join(root, asset_directory, filename),
            os.path.join(root, module_name, filename),
            os.path.join(root, 'scripts', filename),
        ]:
            normalized = os.path.normpath(candidate)
            if normalized in seen:
                continue
            seen.add(normalized)
            candidate_paths.append(normalized)

    for helper_path in candidate_paths:
        if not os.path.isfile(helper_path):
            continue

        spec = importlib.util.spec_from_file_location(f'{module_name}_runtime', helper_path)
        if spec is None or spec.loader is None:
            continue

        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    raise ImportError(f'Could not locate bundled helper script: {filename}')

def load_gsa_helper_module():
    return load_helper_module('sidelink_gsa_auth', 'gsa-auth-helper.py', 'gsa_helper_assets')


def main():
    parser = argparse.ArgumentParser(description='Sidelink Python Helper')
    parser.add_argument('--command', required=True,
                        choices=['gsa-auth', 'pmd3', 'version', 'check'],
                        help='Which helper to run')
    parser.add_argument('rest', nargs=argparse.REMAINDER, help='Additional arguments for pmd3')

    args = parser.parse_args()
    leave_out_the_tunnel_driver()

    if args.command == 'version':
        print(json.dumps({
            'python': sys.version,
            'platform': sys.platform,
            'arch': os.uname().machine if hasattr(os, 'uname') else 'unknown',
            'bundled': getattr(sys, 'frozen', False),
        }))
        return

    if args.command == 'check':
        # Verify all dependencies are available
        checks = {}
        phone_commands = [f'pymobiledevice3.cli.{name}' for name in ('usbmux', 'lockdown', 'remote', 'apps', 'provision')]
        for mod_name in ['srp', 'pbkdf2', 'requests', 'cryptography', 'truststore', 'pymobiledevice3', *phone_commands]:
            try:
                importlib.import_module(mod_name)
                checks[mod_name] = True
            except Exception as e:
                checks[mod_name] = str(e)

        try:
            helper_module = load_gsa_helper_module()
            handle_command = getattr(helper_module, 'handle_command', None)
            if not callable(handle_command):
                raise RuntimeError('handle_command is missing')
            result = handle_command({'command': '__self_check__'})
            checks['gsa_auth'] = result == {'ok': True}
        except Exception as e:
            checks['gsa_auth'] = str(e)

        whole = all(v is True for v in checks.values())
        print(json.dumps({'ok': whole, 'modules': checks}))
        sys.exit(0 if whole else 1)

    if args.command == 'gsa-auth':
        run_gsa_auth()
        return

    if args.command == 'pmd3':
        run_pmd3(args.rest)
        return

def run_gsa_auth():
    """Run sign-in commands with the same helper and errors development uses."""
    try:
        helper_module = load_gsa_helper_module()
    except Exception as e:
        print(json.dumps({'error': True, 'error_code': -102, 'error_message': str(e)}))
        sys.exit(1)
    helper_module.main()

def run_pmd3(extra_args):
    """Run pymobiledevice3 commands by delegating to its CLI."""
    try:
        from pymobiledevice3.__main__ import main as pmd3_main
    except ImportError as e:
        print(json.dumps({'error': f'pymobiledevice3 import failed: {e}'}), file=sys.stderr)
        sys.exit(1)

    # Prepend --no-color for consistent output parsing
    cli_args = ['--no-color'] + extra_args
    sys.argv = ['pymobiledevice3'] + cli_args

    try:
        pmd3_main()
    except SystemExit as e:
        sys.exit(e.code or 0)
    except Exception as e:
        print(json.dumps({'error': str(e)}), file=sys.stderr)
        sys.exit(1)

if __name__ == '__main__':
    main()
