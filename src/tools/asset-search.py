# Copyright FPVSkyline. All Rights Reserved.
#
# asset_search.py -- classify many .uasset files in one Python process.
#
# Why a batch script: `python -m uasset_read <one file>` costs ~180 ms per invocation, almost all of it
# process startup and full-document JSON serialisation. Searching 28,000 assets that way takes hours.
# One process that parses each file and emits only the fields a search needs (class names, object
# names, primary class) keeps the same parser but drops the repeated startup and the large output.
#
# The request travels in an environment variable because -ExecutePythonScript does not carry argv;
# the result is a file because a commandlet's Python log is not reliably captured.

import json
import os
import sys

from uasset_read import parse_package_document as parse_asset


def read_request():
    path = os.environ.get("UE_CODE_PIPELINE_REQUEST", "")
    if not path:
        raise RuntimeError("UE_CODE_PIPELINE_REQUEST is not set")
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def objects_of(document):
    """The object records, whether the parser returned a dataclass or a serialised dict."""
    if isinstance(document, dict):
        return document.get("objects", []) or []
    return getattr(document, "objects", []) or []


def field(obj, name, fallback=None):
    """Read a field from either an ObjectRecord or its serialised dict form."""
    if isinstance(obj, dict):
        return obj.get(name, fallback)
    return getattr(obj, name, fallback)


def class_names(document):
    """The distinct class names present in a parsed package."""
    names = set()
    for obj in objects_of(document):
        cls = field(obj, "class_name") or field(obj, "class")
        if isinstance(cls, str) and cls:
            names.add(cls)
    return sorted(names)


def object_names(document, limit=40):
    names = []
    for obj in objects_of(document):
        name = field(obj, "name")
        if isinstance(name, str) and name and name not in names:
            names.append(name)
        if len(names) >= limit:
            break
    return names


def main():
    request = read_request()
    result_path = request.get("resultPath", "")
    files = request.get("files") or []
    want_objects = bool(request.get("includeObjects", False))

    results = []
    for path in files:
        entry = {"file": path, "ok": False, "classes": [], "errors": []}
        try:
            # depth='package' is enough: class_name and name live on every ObjectRecord at this
            # level, and `object_names`/`class_names` never read a property value. Measured on a
            # real WBP: package 30 ms vs decode 173 ms — a 5.8x saving across a batch.
            document = parse_asset(path, depth='package')
            entry["classes"] = class_names(document)
            if want_objects:
                entry["objects"] = object_names(document)
            entry["ok"] = True
        except Exception as exc:  # noqa: BLE001 - one bad asset must not lose the batch
            entry["errors"].append("{}: {}".format(type(exc).__name__, str(exc)[:160]))
        results.append(entry)

    with open(result_path, "w", encoding="utf-8") as handle:
        json.dump({"results": results}, handle, ensure_ascii=False)


try:
    main()
except Exception as exc:  # noqa: BLE001 - the result file is the only channel back
    try:
        request = read_request()
        with open(request.get("resultPath", "result.json"), "w", encoding="utf-8") as handle:
            json.dump({"results": [], "fatal": "{}: {}".format(type(exc).__name__, str(exc))}, handle)
    except Exception:  # noqa: BLE001
        pass
