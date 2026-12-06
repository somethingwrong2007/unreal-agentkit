import unreal, json, os

# Generic asset property dump.
#
# The wasm runtime can read a DataTable's rows, but a DataAsset that holds its data in the package —
# the normal case for a project class like `AircraftPartRegistry` — is opaque to it. The editor's
# Python API can read any loaded asset's reflected properties, so that is the fallback.
#
# Everything is defensive: a property that cannot be read is recorded as a warning rather than
# aborting the dump, because a partial property list is still worth returning.

req_path = os.environ.get("UE_CODE_PIPELINE_REQUEST", "")
R = {"action": "", "steps": [], "warnings": [], "errors": [], "properties": []}

MAX_VALUE_CHARS = 400
MAX_DEPTH = 3

# Unreal mangles struct field names in generated text: `Mass_31_B0784F5F4C04B5A9F4A08FBB9DF1339B`.
# The trailing guid is an editor artefact, not part of the name a reader wants.
import re as _re
_MANGLED = _re.compile(r"_\d+_[0-9A-Fa-f]{32}$")


def parse_ue_text(text, depth=0):
    """Parse Unreal's struct text form into dict/list/scalar.

    export_text() is the only accessor that works on a StructBase whose fields are not reachable
    through get_editor_property, and it is unambiguous: `(a=1,b=(c=2),d="x",e)` . Field names are
    cleaned because the engine appends a generated suffix to them.
    """
    if depth > 6:
        return text
    i = 0
    n = len(text)

    def parse_value():
        nonlocal i
        while i < n and text[i] in " \t\r\n":
            i += 1
        if i >= n:
            return None
        ch = text[i]
        if ch == '(':
            return parse_struct()
        if ch == '"':
            i += 1
            buf = []
            while i < n and text[i] != '"':
                if text[i] == '\\' and i + 1 < n:
                    i += 1
                buf.append(text[i])
                i += 1
            i += 1
            return ''.join(buf)
        start = i
        while i < n and text[i] not in ',()':
            i += 1
        token = text[start:i].strip()
        try:
            return int(token)
        except Exception:
            try:
                return float(token)
            except Exception:
                return token

    def parse_struct():
        nonlocal i
        i += 1  # (
        out = {}
        while i < n:
            while i < n and text[i] in " \t\r\n,":
                i += 1
            if i >= n:
                break
            if text[i] == ')':
                i += 1
                return out
            start = i
            while i < n and text[i] not in '=,()':
                i += 1
            key = text[start:i].strip()
            if i < n and text[i] == '=':
                i += 1
                out[clean_field_name(key)] = parse_value()
            elif key:
                # A bare token is a flag on the struct (rare) — keep it as true rather than dropping it.
                out[clean_field_name(key)] = True
            else:
                # No key and no '=': the scanner is looking at a character it does not consume
                # (an unnamed nested value, or a stray separator). Advancing is what keeps this
                # from looping forever on input it does not fully understand.
                i += 1
        return out

    return parse_value()


def clean_field_name(name):
    if not isinstance(name, str):
        return str(name)
    return _MANGLED.sub("", name)


def describe(value, depth=0):
    """Render one reflected value as JSON-safe data, bounded in both size and depth."""
    # None must be its own kind: falling through to the numeric branch would report an unset
    # property as "float null", which reads as a number that failed to load.
    if value is None:
        return {"kind": "none", "value": None}
    if isinstance(value, (bool, int, float, str)):
        if isinstance(value, str):
            return {"kind": "string", "value": value[:MAX_VALUE_CHARS]}
        if isinstance(value, bool):
            return {"kind": "bool", "value": value}
        if isinstance(value, int):
            return {"kind": "int", "value": value}
        return {"kind": "float", "value": value}

    # Object references carry a path; reading the object itself would recurse into another package.
    try:
        path = value.get_path_name()
        if isinstance(path, str) and "/" in path:
            return {"kind": "object_ref", "value": path}
    except Exception:
        pass

    # A struct wrapper exposes to_dict(); its fields are not reachable through
    # get_editor_property, so this is the only way to see the values.
    if hasattr(value, "to_dict") and callable(getattr(value, "to_dict", None)):
        try:
            raw = value.to_dict()
            if isinstance(raw, dict) and len(raw) > 0:
                fields = []
                for name, item in list(raw.items())[:24]:
                    fields.append({"name": clean_field_name(name), "value": describe(item, depth + 1)})
                return {"kind": "struct", "type": type(value).__name__, "fields": fields}
        except Exception:
            pass

    # Fall back to Unreal's own text export, parsed back into fields: on a StructBase whose fields
    # get_editor_property cannot reach, this is the only accessor that carries the values.
    if hasattr(value, "export_text") and callable(getattr(value, "export_text", None)):
        try:
            text = value.export_text()
            parsed = parse_ue_text(text)
            if isinstance(parsed, dict) and len(parsed) > 0:
                fields = [{"name": k, "value": describe(v, depth + 1)} for k, v in list(parsed.items())[:24]]
                # The names are the struct's own: a Blueprint struct keeps the author's spelling,
                # so nothing here needs shortening or cleanup beyond the generated suffix.
                return {"kind": "struct", "type": type(value).__name__, "fields": fields,
                        "source": "text_export"}
            return {"kind": "struct_text", "type": type(value).__name__, "value": text[:MAX_VALUE_CHARS]}
        except Exception:
            pass

    # UE returns TMap as its own type: it supports items() but is not a dict.
    if hasattr(value, "items") and callable(getattr(value, "items", None)):
        entries = []
        try:
            for key, item in list(value.items())[:24]:
                entries.append({"key": describe(key, depth + 1), "value": describe(item, depth + 1)})
        except Exception:
            return {"kind": "other", "type": type(value).__name__, "value": str(value)[:MAX_VALUE_CHARS]}
        return {"kind": "map", "entries": entries, "count": len(value)}

    if isinstance(value, (list, tuple)):
        items = [describe(v, depth + 1) if depth < MAX_DEPTH else {"kind": "truncated"}
                 for v in list(value)[:16]]
        return {"kind": "array", "values": items, "count": len(value)}

    if isinstance(value, dict):
        entries = []
        for key, item in list(value.items())[:16]:
            entries.append({"key": describe(key, depth + 1), "value": describe(item, depth + 1)})
        return {"kind": "map", "entries": entries, "count": len(value)}

    if depth >= MAX_DEPTH:
        return {"kind": "truncated", "type": type(value).__name__}

    # A struct: enumerate its own readable members.
    fields = []
    for name in sorted(dir(value)):
        if name.startswith("_"):
            continue
        try:
            member = value.get_editor_property(name)
        except Exception:
            continue
        fields.append({"name": name, "value": describe(member, depth + 1)})
        if len(fields) >= 24:
            break
    if len(fields) > 0:
        return {"kind": "struct", "type": type(value).__name__, "fields": fields}

    return {"kind": "other", "type": type(value).__name__, "value": str(value)[:MAX_VALUE_CHARS]}


def dump_properties(obj):
    """Every readable editor property of one object, in name order."""
    out = []
    for name in sorted(dir(obj)):
        if name.startswith("_"):
            continue
        try:
            value = obj.get_editor_property(name)
        except Exception:
            continue  # not an editor property (a method, or not exposed)
        out.append({"name": name, "value": describe(value)})
        if len(out) >= 200:
            R["warnings"].append("property list truncated at 200 entries")
            break
    return out


if not req_path or not os.path.exists(req_path):
    R["errors"].append("request file not provided via UE_CODE_PIPELINE_REQUEST")
else:
    with open(req_path, "r", encoding="utf-8") as f:
        req = json.load(f)
    R["action"] = req.get("action", "")

    def step(name, fn):
        try:
            v = fn()
            R["steps"].append({"step": name, "ok": True, "value": str(v)[:300]})
            return v
        except Exception as e:
            R["steps"].append({"step": name, "ok": False, "value": type(e).__name__ + ": " + str(e)[:300]})
            R["errors"].append(name + ": " + str(e)[:200])
            return None

    def normalize_package(path):
        # /Game/A/B.B -> /Game/A/B ; a bare path is already a package path.
        if not isinstance(path, str) or not path.startswith("/"):
            return ""
        last = path.rsplit("/", 1)[-1]
        return path.split(".")[0] if "." in last else path

    if R["action"] == "dump":
        package = normalize_package(req.get("assetPath", ""))
        if len(package) == 0:
            R["errors"].append("assetPath must be a package path such as /Game/Data/DA_Rifle")
        else:
            asset = step("load_asset", lambda: unreal.load_asset(package))
            if asset is not None:
                R["assetPath"] = package
                R["assetName"] = str(asset.get_name())
                R["className"] = str(asset.get_class().get_name())
                R["classPath"] = str(asset.get_class().get_path_name())
                R["properties"] = dump_properties(asset)

                # A Blueprint-class asset keeps its fields as Blueprint variables, which the dir()
                # walk cannot see. The names come from the class package (read offline by the caller)
                # and get_editor_property resolves them by reflection.
                wanted = req.get("names") or []
                if len(R["properties"]) == 0 and isinstance(wanted, list) and len(wanted) > 0:
                    named = []
                    for name in wanted[:200]:
                        if not isinstance(name, str):
                            continue
                        try:
                            named.append({"name": name, "value": describe(asset.get_editor_property(name))})
                        except Exception as e:
                            R["warnings"].append("could not read %s: %s" % (name, str(e)[:120]))
                    if len(named) > 0:
                        R["properties"] = named
                        R["readByName"] = True

                # A DataAsset whose class came from a Blueprint stores its fields as Blueprint
                # variables. UE's Python wrapper only exposes C++-reflected properties as attributes,
                # so the walk above finds none of them — which looks identical to "the asset has no
                # data". Say which case this is instead of returning an empty success.
                cls_name = R.get("className", "")
                if len(R["properties"]) == 0 and (
                        cls_name.endswith("_C") or cls_name.startswith("PDA_") or cls_name.startswith("BDA_")):
                    R["warnings"].append(
                        "this asset's class came from a Blueprint (%s); its fields are Blueprint variables, "
                        "which the editor's Python property walk does not expose. Read the class package "
                        "with ue_blueprint_export for the variable list, or use a project commandlet that "
                        "knows the struct." % cls_name)

                # A DataTable also knows its row struct and rows; those are the useful part and the
                # property dump alone would not show them.
                row_struct = None
                try:
                    row_struct = asset.get_editor_property("row_struct")
                except Exception:
                    row_struct = None
                if row_struct is not None:
                    R["rowStruct"] = str(row_struct.get_path_name())
                    names = step("get_row_names",
                                 lambda: unreal.DataTableFunctionLibrary.get_data_table_row_names(asset))
                    if names is not None:
                        R["rowNames"] = [str(n) for n in names][:500]

    elif R["action"] == "info":
        package = normalize_package(req.get("assetPath", ""))
        if len(package) > 0:
            registry = step("get_registry", lambda: unreal.AssetRegistryHelpers.get_asset_registry())
            if registry is not None:
                step("wait_for_completion", lambda: registry.wait_for_completion())
                data = step("find_asset_data",
                            lambda: registry.get_asset_by_object_path(package + "." + package.rsplit("/", 1)[-1]))
                if data is not None:
                    R["assetPath"] = package
                    R["className"] = str(data.asset_class_path.asset_name)
    else:
        R["errors"].append("unknown action: " + str(R["action"]))

    with open(req.get("resultPath"), "w", encoding="utf-8") as f:
        json.dump(R, f, indent=2)

unreal.log("DATA_EXPORT_DONE")
