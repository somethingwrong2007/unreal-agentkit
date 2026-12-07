# Copyright FPVSkyline. All Rights Reserved.
#
# material_audit.py -- read a material's parameters and its property input chains inside the editor.
#
# Why this runs inside the editor: a material graph is not stored in the .uasset in any form a text
# reader can follow. Node types, wiring and instance overrides only exist once the material is loaded,
# and only MaterialEditingLibrary can walk them. Reading the package offline gives you a name and a
# size, not the graph.
#
# The request travels in the environment because -ExecutePythonScript does not pass sys.argv tokens
# through; the result is written to a file because a commandlet's Python log does not reliably reach
# -stdout, so a crash would otherwise leave no evidence at all.
#
# Output: the JSON file named by request.resultPath.

import json
import os
import re

import unreal

MEL = unreal.MaterialEditingLibrary
MP = unreal.MaterialProperty

# The properties worth following. A material's look is decided by these chains, and a
# MaterialFunctionCall anywhere inside one means the material inherits behaviour from elsewhere.
TRACKED_PROPERTIES = (
    ("opacity", "MP_OPACITY"),
    ("opacity_mask", "MP_OPACITY_MASK"),
    ("emissive_color", "MP_EMISSIVE_COLOR"),
    ("base_color", "MP_BASE_COLOR"),
    ("metallic", "MP_METALLIC"),
    ("roughness", "MP_ROUGHNESS"),
    ("specular", "MP_SPECULAR"),
    ("normal", "MP_NORMAL"),
)

MAX_NODES = 60
MAX_DEPTH = 5


def read_request():
    path = os.environ.get("UE_CODE_PIPELINE_REQUEST", "")
    if not path:
        raise RuntimeError("UE_CODE_PIPELINE_REQUEST is not set")
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def parameter_names(library, material):
    """The material's declared parameters, by kind.

    Each getter is called defensively: a material with no parameters of one kind may still expose the
    others, and one failing getter must not lose the whole report.
    """
    out = {}
    for label, getter in (
        ("scalar", "get_scalar_parameter_names"),
        ("vector", "get_vector_parameter_names"),
        ("texture", "get_texture_parameter_names"),
        ("static_switch", "get_static_switch_parameter_names"),
    ):
        try:
            names = getattr(library, getter)(material) or []
            out[label] = sorted(str(name) for name in names)
        except Exception as exc:  # noqa: BLE001 - report, never raise
            out[label] = []
            out.setdefault("errors", []).append("{} failed: {}".format(getter, exc))
    return out


def describe_node(node):
    """A node's class and, where it has one, the parameter it names."""
    info = {"class": node.get_class().get_name()}
    for prop in ("parameter_name", "function", "material_expression", "text"):
        try:
            value = node.get_editor_property(prop)
        except Exception:  # noqa: BLE001 - most nodes do not have most of these
            continue
        if value is None:
            continue
        if prop == "function":
            try:
                info["function"] = value.get_path_name()
            except Exception:  # noqa: BLE001
                info["function"] = str(value)
        elif prop == "text":
            text = str(value)
            if text:
                info["text"] = text[:80]
        else:
            text = str(value)
            if text:
                info["parameter"] = text
    return info


def walk_chain(material, root):
    """Breadth-first over a property's inputs.

    Bounded in both node count and depth: a material graph can contain a cycle through a
    MaterialFunctionCall, and an unbounded walk would never return.
    """
    nodes = []
    seen = set()
    queue = [(root, 0)]
    has_function_call = False
    while queue and len(seen) < MAX_NODES:
        node, depth = queue.pop(0)
        if node is None or depth > MAX_DEPTH:
            continue
        try:
            key = node.get_path_name()
        except Exception:  # noqa: BLE001
            key = str(id(node))
        if key in seen:
            continue
        seen.add(key)
        info = describe_node(node)
        info["depth"] = depth
        nodes.append(info)
        if info["class"] == "MaterialExpressionMaterialFunctionCall":
            has_function_call = True
        try:
            for child in MEL.get_inputs_for_material_expression(material, node) or []:
                queue.append((child, depth + 1))
        except Exception:  # noqa: BLE001
            continue
    return nodes, has_function_call


def describe_material(material):
    out = {
        "path": material.get_path_name(),
        "class": material.get_class().get_name(),
        "shading_model": None,
        "blend_mode": None,
        "two_sided": None,
        "used_with_instanced_static_meshes": None,
        "parameters": {},
        "chains": {},
        "warnings": [],
    }
    for prop in ("shading_model", "blend_mode", "two_sided", "used_with_instanced_static_meshes"):
        try:
            out[prop] = str(material.get_editor_property(prop))
        except Exception:  # noqa: BLE001
            out["warnings"].append("could not read {}".format(prop))

    out["parameters"] = parameter_names(MEL, material)
    for error in out["parameters"].pop("errors", []):
        out["warnings"].append(error)

    for label, enum_name in TRACKED_PROPERTIES:
        if not hasattr(MP, enum_name):
            continue
        try:
            root = MEL.get_material_property_input_node(material, getattr(MP, enum_name))
        except Exception as exc:  # noqa: BLE001
            out["warnings"].append("{} chain unavailable: {}".format(label, exc))
            continue
        if root is None:
            continue
        nodes, has_function_call = walk_chain(material, root)
        out["chains"][label] = {
            "root": describe_node(root),
            "nodes": nodes,
            "node_count": len(nodes),
            "has_function_call": has_function_call,
        }
    return out


def render_value(value):
    """A parameter value as plain JSON.

    `str()` on a struct is not usable here: it renders as
    `<Struct 'LinearColor' (0x0000021256AEABA0) {r: 1.0, ...}>`, and the address differs on every run,
    so two identical materials would produce two different reports. A LinearColor becomes an object of
    its channels and any other struct falls back to its editor properties.
    """
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    try:
        if isinstance(value, unreal.LinearColor):
            return {"r": value.r, "g": value.g, "b": value.b, "a": value.a}
    except Exception:  # noqa: BLE001
        pass
    # A struct reached through Python exposes its members as attributes.
    channels = {}
    for channel in ("r", "g", "b", "a", "x", "y", "z", "w"):
        try:
            member = getattr(value, channel)
        except Exception:  # noqa: BLE001
            continue
        if isinstance(member, (int, float)):
            channels[channel] = member
    if channels:
        return channels
    text = str(value)
    # Drop the address before it reaches a report that is compared between runs.
    return re.sub(r"0x[0-9A-Fa-f]+", "0x?", text)


def describe_instance(instance):
    out = {
        "path": instance.get_path_name(),
        "class": instance.get_class().get_name(),
        "parent": None,
        "overrides": {},
        "warnings": [],
    }
    try:
        parent = instance.get_editor_property("parent")
        out["parent"] = parent.get_path_name() if parent else None
    except Exception:  # noqa: BLE001
        out["warnings"].append("could not read parent")

    for label, prop in (
        ("scalar", "scalar_parameter_values"),
        ("vector", "vector_parameter_values"),
        ("texture", "texture_parameter_values"),
    ):
        values = {}
        try:
            for entry in instance.get_editor_property(prop) or []:
                try:
                    info = entry.get_editor_property("parameter_info")
                    name = str(info.get_editor_property("name"))
                    values[name] = render_value(entry.get_editor_property("parameter_value"))
                except Exception:  # noqa: BLE001
                    continue
        except Exception as exc:  # noqa: BLE001
            out["warnings"].append("{} unavailable: {}".format(prop, exc))
        out["overrides"][label] = values
    return out


def main():
    request = read_request()
    result_path = request.get("resultPath", "")
    asset_paths = request.get("assetPaths") or []
    if isinstance(asset_paths, str):
        asset_paths = [asset_paths]

    materials = []
    instances = []
    errors = []

    for asset_path in asset_paths:
        try:
            asset = unreal.load_asset(asset_path)
        except Exception as exc:  # noqa: BLE001
            errors.append("load_asset({}) failed: {}".format(asset_path, exc))
            continue
        if asset is None:
            errors.append("{} not found".format(asset_path))
            continue
        try:
            if isinstance(asset, unreal.MaterialInstance):
                instances.append(describe_instance(asset))
            elif isinstance(asset, unreal.MaterialInterface):
                materials.append(describe_material(asset))
            else:
                errors.append("{} is a {}, not a material".format(asset_path, asset.get_class().get_name()))
        except Exception as exc:  # noqa: BLE001
            errors.append("{}: {}".format(asset_path, exc))

    payload = {
        "materials": materials,
        "instances": instances,
        "errors": errors,
    }
    with open(result_path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)


try:
    main()
except Exception as exc:  # noqa: BLE001 - the result file is the only channel back
    try:
        request = read_request()
        with open(request.get("resultPath", "result.json"), "w", encoding="utf-8") as handle:
            json.dump({"materials": [], "instances": [], "errors": ["fatal: {}".format(exc)]}, handle)
    except Exception:  # noqa: BLE001
        pass
