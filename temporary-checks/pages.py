"""The pages this part changes, in a browser: wide and narrow, light and dark."""
from person import *
import urllib.error
from selenium import webdriver
from selenium.webdriver.common.by import By

OUT = Path(os.environ['CHECK_PICTURES'])
OUT.mkdir(parents=True, exist_ok=True)
work = Path(tempfile.mkdtemp(prefix='pages '))
home, data, env = new_home(work, 4010)
server = Server()
terminal = Terminal(npx(starter_for(server, work / 'package'), '--no-open'), env, cwd=work)
if terminal.until(r'Start at login\? \(y/N\)', 200): terminal.type('\r')
terminal.until('Apps renew only', 90)
urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4010/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
options = webdriver.ChromeOptions()
for word in ('--headless=new', '--hide-scrollbars', '--force-device-scale-factor=2'): options.add_argument(word)
browser = webdriver.Chrome(options=options)


def shoot(name, whole=False):
    if whole:
        height = browser.execute_script('return document.documentElement.scrollHeight')
        browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height, 'deviceScaleFactor': 1, 'mobile': False})
        time.sleep(.5)
    browser.save_screenshot(str(OUT / f'{name}.png'))


docs = subprocess.Popen(['npm', 'run', 'docs:preview', '--', '--port', '5177'], cwd=HERE.parent, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(6)
for width, height, size in ((1280, 900, 'wide'), (390, 844, 'narrow')):
    for theme in ('dark',):  # The page has no other.
        browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height, 'deviceScaleFactor': 2, 'mobile': size == 'narrow'})
        browser.execute_cdp_cmd('Emulation.setEmulatedMedia', {'features': [{'name': 'prefers-color-scheme', 'value': theme}]})
        browser.get('http://localhost:4010'); time.sleep(2)
        shoot(f'page-login-{size}')
        browser.find_element(By.XPATH, "//button[contains(., 'Forgot your password')]").click(); time.sleep(1)
        browser.execute_script("document.getElementById('dashboard-recovery').scrollIntoView({block: 'center'})"); time.sleep(.3)
        shoot(f'page-login-forgot-{size}')
        browser_lines = browser.find_element(By.CSS_SELECTOR, '#dashboard-recovery pre').text.splitlines()
        check(f'{size}: nothing sticks out', browser.execute_script('return document.documentElement.scrollWidth <= innerWidth'))
        if theme == 'dark':
            for page in ('npx', 'dashboard-recovery', 'troubleshooting', 'configuration', 'release-notes', 'cli-reference', 'wifi-renewal'):
                browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height, 'deviceScaleFactor': 1, 'mobile': size == 'narrow'})
                browser.get(f'http://localhost:5177/sidelink/{page}'); time.sleep(2)
                check(f'docs, {page}, {size}: the page itself', browser.current_url.endswith('/' + page) and browser.title not in ('SideLink Docs', '404'), browser.title)
                print(page, browser.title, browser.current_url)
                shoot(f'docs-{page}-{size}', whole=True)
# The same page from a SideLink that npx did not start.
program = next(one for one in (data / 'programs').iterdir() if one.is_dir() and one.name[0].isdigit())
plain = {**{name: value for name, value in env.items() if name not in ('SIDELINK_STARTED_BY', 'PORT')}, **{name: value.replace('4010', '4011') for name, value in env.items() if value == '4010'}, 'SIDELINK_DATA_DIR': str(work / 'not from npx')}
other = subprocess.Popen([str(program / 'SideLink'), 'dist/server/index.js'], cwd=program, env=plain, stdout=open(work / 'other.txt', 'w'), stderr=subprocess.STDOUT)
for _ in range(60):
    try: urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4011/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read(); break
    except OSError: time.sleep(.5)
else: print((work / 'other.txt').read_text())
for width, height, size in ((1280, 900, 'wide'), (390, 844, 'narrow')):
    browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height, 'deviceScaleFactor': 2, 'mobile': size == 'narrow'})
    browser.get('http://localhost:4011'); time.sleep(2)
    browser.find_element(By.XPATH, "//button[contains(., 'Forgot your password')]").click(); time.sleep(1)
    panel = browser.find_element(By.ID, 'dashboard-recovery')
    browser.execute_script("arguments[0].scrollIntoView({block: 'center'})", panel); time.sleep(.3)
    shoot(f'page-login-forgot-without-npx-{size}')
    check(f'{size}: without npx the page does not name it', 'npx' not in panel.text and 'In the desktop app' in panel.text, panel.text)
other.terminate()
# The reset in Settings, as the desktop app shows it: with what that one would tell the page.
urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4010/api/auth/login', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'}))
long = '/Users/you/Library/Application Support/sidelink'
for name, scope in {'usual': {'dataDir': long, 'uploadDir': None, 'key': 'own'}, 'older-and-other-folders': {'dataDir': '/Volumes/A disk with a long name/SideLink/my data', 'uploadDir': '/Volumes/Another disk/without-any-space-in-its-very-long-name/app-files', 'key': 'shared'}}.items():
    for width, height, size in ((1280, 900, 'wide'), (390, 844, 'narrow')):
        browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height, 'deviceScaleFactor': 2, 'mobile': size == 'narrow'})
        stub = browser.execute_cdp_cmd('Page.addScriptToEvaluateOnNewDocument', {'source': 'window.sidelink = new Proxy({ isElectron: true, getVersion: () => Promise.resolve("0.9.0"), getPlatform: () => Promise.resolve("darwin"), getUpdaterState: () => Promise.resolve({ type: "not-available" }), getResetScope: () => Promise.resolve(' + json.dumps(scope) + ') }, { get: (all, name) => name in all ? all[name] : String(name).startsWith("on") ? () => () => {} : () => Promise.resolve(null) });'})
        browser.get('http://localhost:4010'); time.sleep(1.5)
        fields = browser.find_elements(By.CSS_SELECTOR, 'input')
        if len(fields) >= 2 and browser.find_elements(By.CSS_SELECTOR, 'input[type=password]'):
            fields[0].clear(); fields[0].send_keys('owner'); fields[1].send_keys('only for this check'); browser.find_element(By.CSS_SELECTOR, 'button[type=submit]').click(); time.sleep(2)
        browser.get('http://localhost:4010/settings'); time.sleep(2.5)
        [one.click() for one in browser.find_elements(By.XPATH, "//button[normalize-space(.)='System']")[:1]]; time.sleep(1.5)
        button = [one for one in browser.find_elements(By.XPATH, "//button[contains(., 'Reset SideLink')]")]
        check(f'reset, {name}, {size}: Settings has it', bool(button), browser.current_url)
        if not button: shoot(f'reset-{name}-{size}-nothing'); continue
        browser.execute_script("arguments[0].scrollIntoView({block: 'end'}); window.scrollBy(0, 40)", button[0]); time.sleep(.6)
        shoot(f'reset-{name}-{size}')
        check(f'reset, {name}, {size}: shows the folder that is used', scope['dataDir'] in browser.find_element(By.TAG_NAME, 'body').text)
        browser.execute_script('arguments[0].click()', button[0]); time.sleep(.8)
        asked = browser.find_element(By.CSS_SELECTOR, 'dialog[open]').text
        shoot(f'reset-{name}-{size}-question')
        check(f'reset, {name}, {size}: the question says what goes and what stays', scope['dataDir'] in asked and (not scope['uploadDir'] or scope['uploadDir'] in asked and 'the app files,' not in asked) and ('The key in the key store of your computer stays' in asked) == (scope['key'] == 'shared') and ('Copies and backups of its data folder cannot be opened after that' in asked) == (scope['key'] == 'own'), asked)
        check(f'reset, {name}, {size}: nothing sticks out', browser.execute_script("const d = document.querySelector('dialog[open] .sl-modal-panel'); return [...d.querySelectorAll('p')].every((p) => p.scrollWidth <= p.clientWidth + 1)"))
        browser.execute_cdp_cmd('Page.removeScriptToEvaluateOnNewDocument', stub)

# Before the app has said what goes, and when it cannot say it.
for width, height, size in ((1280, 900, 'wide'), (390, 844, 'narrow')):
    browser.execute_cdp_cmd('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height, 'deviceScaleFactor': 2, 'mobile': size == 'narrow'})
    for state, answer in {'waiting': '() => new Promise(() => {})', 'failed': '() => (window.tries = (window.tries || 0) + 1) < 3 ? Promise.reject(new Error("no")) : Promise.resolve(' + json.dumps({'dataDir': long, 'uploadDir': None, 'key': 'own'}) + ')'}.items():
        stub = browser.execute_cdp_cmd('Page.addScriptToEvaluateOnNewDocument', {'source': 'window.sidelink = new Proxy({ isElectron: true, getVersion: () => Promise.resolve("0.9.0"), getPlatform: () => Promise.resolve("darwin"), getUpdaterState: () => Promise.resolve({ type: "not-available" }), getResetScope: ' + answer + ', resetFresh: () => { window.wasReset = true; return Promise.resolve(); } }, { get: (all, name) => name in all ? all[name] : String(name).startsWith("on") ? () => () => {} : () => Promise.resolve(null) });'})
        browser.get('http://localhost:4010/settings'); time.sleep(2.5)
        [one.click() for one in browser.find_elements(By.XPATH, "//button[normalize-space(.)='System']")[:1]]; time.sleep(1.5)
        title = browser.find_element(By.XPATH, "//*[self::h2 or self::h3][normalize-space(.)='Reset SideLink']")
        browser.execute_script("arguments[0].scrollIntoView({block: 'center'})", title); time.sleep(.6)
        shoot(f'reset-{state}-{size}')
        buttons = lambda: browser.find_elements(By.XPATH, "//button[contains(., 'Reset SideLink')]")
        check(f'reset, {state}, {size}: there is no button yet', not buttons())
        body = browser.find_element(By.TAG_NAME, 'body').text
        if state == 'waiting': check(f'reset, {state}, {size}: says what it waits for', 'Loading...' in body)
        else:
            check(f'reset, {state}, {size}: says what went wrong', 'The list of what goes did not load. The app did not answer.' in body and len(browser.find_elements(By.CSS_SELECTOR, '[role=alert]')) >= 1)
            again = lambda: browser.find_element(By.XPATH, "//button[normalize-space(.)='Try again']")
            # React asks twice in development only, so the third answer is the first good one.
            for _ in range(3):
                if not browser.find_elements(By.XPATH, "//button[normalize-space(.)='Try again']"): break
                browser.execute_script('arguments[0].click()', again()); time.sleep(.6)
            button = buttons()[0]
            check(f'reset, {state}, {size}: trying again works', button.is_enabled() and long in browser.find_element(By.TAG_NAME, 'body').text)
            browser.execute_script('arguments[0].click()', button); time.sleep(.6)
            check(f'reset, {state}, {size}: and then it asks', long in browser.find_element(By.CSS_SELECTOR, 'dialog[open]').text)
        check(f'reset, {state}, {size}: nothing sticks out', browser.execute_script('return document.documentElement.scrollWidth <= innerWidth'))
        browser.execute_cdp_cmd('Page.removeScriptToEvaluateOnNewDocument', stub)

# Does what the page says, line by line, while SideLink runs, and nothing else.
lines = browser_lines
print('     the page says:', lines)
check('the page names three commands', lines == ['npx sidelink stop', 'npx sidelink password', 'npx sidelink'], lines)
starter = work / 'package' / 'starter.tgz'
for line in lines:
    words = line.split()[2:]
    step = Terminal(npx(starter, *words), env, cwd=work)
    if words == ['password']:
        for question, answer in (('Your SideLink username:', 'owner'), ('New SideLink password:', 'another one for this check'), ('Confirm new password:', 'another one for this check')):
            step.until(question, 60); step.type(answer + '\r')
    if words: check(f'{line}: ends well', step.end(60) == 0, step.words[-400:])
    else: check(f'{line}: runs', step.until('Apps renew only', 90), step.words[-400:])
def sign_in(password):
    try: return urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4010/api/auth/login', data=json.dumps({'username': 'owner', 'password': password}).encode(), headers={'Content-Type': 'application/json'})).status
    except urllib.error.HTTPError as error: return error.code
check('and the new password works', (sign_in('another one for this check'), sign_in('only for this check')) == (200, 401))
browser.quit(); docs.terminate(); step.ctrl_c(); step.end(); terminal.end()
print_result()
