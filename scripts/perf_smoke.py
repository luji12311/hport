import argparse
import json
import time
from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument("--cdp", default="http://127.0.0.1:9338")
parser.add_argument("--rounds", type=int, default=3)
args = parser.parse_args()

routes = [
    ("library", "我的对话"),
    ("migrate", "迁移对话"),
    ("plugins", "插件"),
    ("settings", "设置"),
]

with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(args.cdp)
    page = browser.contexts[0].pages[0]
    results = {
        "navigation": page.evaluate("performance.getEntriesByType('navigation').map(x=>({dom:x.domContentLoadedEventEnd,load:x.loadEventEnd}))"),
        "routes": {},
        "dropdown": [],
    }
    for name, label in routes:
        samples = []
        for _ in range(args.rounds):
            start = time.perf_counter()
            page.locator(f".nav-item:has-text('{label}')").first.click()
            page.wait_for_timeout(80)
            samples.append(round((time.perf_counter() - start) * 1000, 1))
        results["routes"][name] = samples
    for _ in range(args.rounds):
        start = time.perf_counter()
        page.goto(page.url.split("#")[0] + "#/migrate")
        page.wait_for_timeout(120)
        page.locator(".route-card").first.click()
        page.locator(".tool-picker-option").first.wait_for()
        results["dropdown"].append(round((time.perf_counter() - start) * 1000, 1))
        page.keyboard.press("Escape")
        page.wait_for_timeout(80)
    print(json.dumps(results, ensure_ascii=False, indent=2))
