#!/usr/bin/env python3
"""Drives the distributable in WebKitGTK, the engine family of Safari, and records what it shows.

    xvfb-run -a python3 tools/webkit_run.py <file.html> <steps.json> <out.json> [snapshot.png]

steps.json: [{"label": "...", "js": "code run in the page"}]. After each step the driver waits
until the page has settled and stores the form state, the copied report, the banner, the
headline, the element that has the focus and, once a step has defined `t.angle`, what that
function returns (the chevron-angle card). tools/webkit_check.mjs writes the steps and compares
the record with the sources.

Needs the Ubuntu packages gir1.2-webkit2-4.1, python3-gi, python3-gi-cairo and xvfb, and the
Python they were built for (python3.12 on Ubuntu 24.04).
"""
import json
import os
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2  # noqa: E402

path, steps_path, out_path = sys.argv[1:4]
shot_path = sys.argv[4] if len(sys.argv) > 4 else None
steps = json.load(open(steps_path, encoding="utf-8"))

# what runs inside the page: shared with the Playwright driver of tools/webkit_check.mjs
ERROR_HOOK, HELPERS = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "page_driver.js"), encoding="utf-8").read().split("// ---- helpers ----\n")

record = {"requests": [], "steps": [], "webkit": "%d.%d.%d" % (WebKit2.get_major_version(), WebKit2.get_minor_version(), WebKit2.get_micro_version())}

manager = WebKit2.UserContentManager()
manager.add_script(WebKit2.UserScript(ERROR_HOOK, WebKit2.UserContentInjectedFrames.ALL_FRAMES, WebKit2.UserScriptInjectionTime.START, None, None))
view = WebKit2.WebView.new_with_user_content_manager(manager)
view.connect("resource-load-started", lambda v, resource, request: record["requests"].append(request.get_uri()))
win = Gtk.OffscreenWindow()
win.set_default_size(1440, 900)
win.add(view)
win.show_all()


def finish(code=0):
    json.dump(record, open(out_path, "w", encoding="utf-8"), ensure_ascii=False)
    Gtk.main_quit()
    return False


def evaluate(code, then):
    def done(v, res, _):
        try:
            value = v.evaluate_javascript_finish(res)
            then(value.to_string())
        except GLib.Error as e:
            record.setdefault("driver_errors", []).append(str(e))
            then(None)

    view.evaluate_javascript(code, -1, None, None, None, done, None)


def wait_settled(then, tries=0):
    def got(v):
        if v == "true":
            then()
        elif tries > 900:  # 90 s
            record.setdefault("driver_errors", []).append("timeout waiting for the page to settle")
            then()
        else:
            GLib.timeout_add(100, lambda: wait_settled(then, tries + 1) and False)

    evaluate("String(window.__t.settled())", got)
    return False


def run_step(i):
    if i >= len(steps):
        return snapshot_and_finish()
    step = steps[i]

    def after_js(_):
        def snap():
            def got(v):
                rec = json.loads(v) if v else {"failed": True}
                rec["label"] = step["label"]
                record["steps"].append(rec)
                run_step(i + 1)

            evaluate("window.__t.snapshot()", got)

        # the page debounces typing by 220 ms
        GLib.timeout_add(300, lambda: wait_settled(snap))

    evaluate("(function(){ var t = window.__t; %s; return 'ok'; })()" % step["js"], after_js)
    return False


def snapshot_and_finish():
    if not shot_path:
        return finish()

    def got(v, res, _):
        try:
            surface = v.get_snapshot_finish(res)
            surface.write_to_png(shot_path)
        except Exception as e:  # a missing picture is not a failed check
            record.setdefault("driver_errors", []).append("snapshot: %s" % e)
        finish()

    view.get_snapshot(WebKit2.SnapshotRegion.VISIBLE, WebKit2.SnapshotOptions.NONE, None, got, None)
    return False


def on_load(v, event):
    if event != WebKit2.LoadEvent.FINISHED:
        return

    def started(v2):
        record["started"] = v2
        evaluate("navigator.userAgent", lambda ua: record.__setitem__("userAgent", ua))
        evaluate(HELPERS, lambda _: GLib.timeout_add(300, lambda: wait_settled(lambda: run_step(0))))

    GLib.timeout_add(500, lambda: evaluate("String(window.__bpheStarted === true)", started) and False)


view.connect("load-changed", on_load)
view.connect("load-failed", lambda *a: (record.setdefault("driver_errors", []).append("load failed"), finish()))
GLib.timeout_add_seconds(1500, lambda: (record.setdefault("driver_errors", []).append("overall timeout"), finish()))
view.load_uri(GLib.filename_to_uri(path, None))
Gtk.main()
