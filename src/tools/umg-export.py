# Copyright FPVSkyline. All Rights Reserved.
#
# umg_export.py -- read a Widget Blueprint's live layout and render it to PNG inside the editor.
#
# Why this needs the editor: a widget's screen bounds come from a Slate instance
# (`GetCachedWidget()->GetTickSpaceGeometry()`), and a picture of the UI is Slate output. Neither is
# stored in the .uasset, so an offline package reader can report the authored tree but not the layout
# or the image.
#
# Adapted from the approach in UE-UMG-MCP (MIT, github.com/winyunq/UnrealMotionGraphicsMCP), whose
# `get_layout_data` uses the same geometry call. Unlike that project we return a bounded, structured
# report rather than a complete snapshot: an agent needs the shape of a UI and the few properties it
# asked about, not a dump it will mistake for a replaceable document.

import json
import os

import unreal

MAX_WIDGETS = 400
MAX_DEPTH = 12


def read_request():
    path = os.environ.get("UE_CODE_PIPELINE_REQUEST", "")
    if not path:
        raise RuntimeError("UE_CODE_PIPELINE_REQUEST is not set")
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def widget_name(widget):
    try:
        return str(widget.get_name())
    except Exception:  # noqa: BLE001
        return str(widget)


def widget_class(widget):
    try:
        return widget.get_class().get_name()
    except Exception:  # noqa: BLE001
        return "?"


def render_value(value, depth=0):
    """A widget property as plain JSON, with the heap addresses that `str()` adds removed."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    for channel in ("r", "g", "b", "a"):
        try:
            member = getattr(value, channel)
        except Exception:  # noqa: BLE001
            continue
        if isinstance(member, (int, float)):
            return {"r": float(getattr(value, "r", 0)), "g": float(getattr(value, "g", 0)),
                    "b": float(getattr(value, "b", 0)), "a": float(getattr(value, "a", 0))}
    if depth >= 2:
        return "…"
    if isinstance(value, (list, tuple)):
        return [render_value(v, depth + 1) for v in value[:16]]
    if isinstance(value, dict):
        return {str(k): render_value(v, depth + 1) for k, v in list(value.items())[:16]}
    text = str(value)
    # Struct reprs include a heap address, which differs on every run and makes reports incomparable.
    import re
    return re.sub(r"0x[0-9A-Fa-f]+", "0x?", text)[:200]


def describe_widget(widget, properties):
    """Name, class, slot geometry and the requested properties of one widget."""
    out = {
        "name": widget_name(widget),
        "class": widget_class(widget),
        "geometry": None,
        "properties": {},
    }
    try:
        cached = widget.get_cached_widget()
    except Exception:  # noqa: BLE001
        cached = None
    if cached is not None and hasattr(cached, "get_tick_space_geometry"):
        try:
            bounds = cached.get_tick_space_geometry().get_layout_bounding_rect()
            out["geometry"] = {
                "left": bounds.left, "top": bounds.top,
                "right": bounds.right, "bottom": bounds.bottom,
                "width": bounds.right - bounds.left,
                "height": bounds.bottom - bounds.top,
            }
        except Exception:  # noqa: BLE001
            pass

    for prop in properties:
        try:
            out["properties"][prop] = render_value(widget.get_editor_property(prop))
        except Exception as exc:  # noqa: BLE001
            out["properties"][prop] = {"unavailable": str(exc)[:120]}
    return out


def walk_tree(widget, out, properties, depth=0):
    """Depth-first over the authored widget tree, bounded in count and depth."""
    if widget is None or depth > MAX_DEPTH or len(out) >= MAX_WIDGETS:
        return
    out.append(describe_widget(widget, properties))
    for child in get_children(widget):
        walk_tree(child, out, properties, depth + 1)


def get_children(widget):
    """The authored children of a widget, through PanelWidget or WidgetTree where available."""
    candidates = []
    for method in ("get_all_children", "get_children"):
        try:
            children = getattr(widget, method)()
            if children:
                candidates = list(children)
                break
        except Exception:  # noqa: BLE001
            continue
    if not candidates:
        try:
            for slot in widget.get_editor_property("slots") or []:
                content = slot.get_editor_property("content") if hasattr(slot, "get_editor_property") else None
                if content is not None:
                    candidates.append(content)
        except Exception:  # noqa: BLE001
            pass
    return candidates


def render_to_png(blueprint, output_path, width, height):
    """Render a Widget Blueprint to PNG using a temporary editor utility widget.

    This is the one operation that is genuinely Slate-only. Widgets that were never instantiated have
    no geometry, so the widget is created through the factory and shown briefly in a utility widget
    before the capture. A failure here must not lose the JSON report, so the caller treats it as a
    warning rather than a fatal error.
    """
    try:
        widget_class = blueprint.generated_class()
        if widget_class is None:
            return "the blueprint has no generated class"

        # CreateEditorUtilityWidget returns a widget already set up for designer rendering.
        factory = unreal.EditorUtilityWidgetBlueprintFactory()
        factory.blueprint_class = unreal.EditorUtilityWidgetBlueprint
        # Keep the temporary asset out of the user's Content tree: it is created in a scratch package.
        path = "/Engine/Transient/UMGCapture"
        util = unreal.AssetToolsHelpers.get_asset_tools().create_asset(
            "UMGCapture_" + str(os.getpid()), path, None, unreal.EditorUtilityWidgetBlueprint, factory
        )
        if util is None:
            return "could not create the temporary capture utility widget"

        try:
            root = util.get_editor_property("widget_tree").root_widget
            if root is None:
                return "the temporary capture widget has no root"
            slot = root.add_child(widget_class())
            if slot is None:
                return "could not add the widget to the capture tree"
            widget = slot.get_editor_property("content") if hasattr(slot, "get_editor_property") else None
            if widget is None:
                widget = slot.content if hasattr(slot, "content") else None
            if widget is None:
                return "could not resolve the rendered widget"

            # Layout has to tick once before geometry is valid.
            try:
                unreal.EditorUtilityLibrary.force_asset_save()
            except Exception:  # noqa: BLE001
                pass
            widget.force_layout_prepass(unreal.Vector2D(width, height))
            captured = widget.get_cached_widget()
            if captured is None:
                return "the widget has no Slate instance after the layout prepass"

            image = unreal.SlateBlueprintLibrary.capture_widget(
                captured, unreal.Vector2D(width, height), False
            )
            if image is None:
                return "capture_widget returned no image"
            ok = unreal.ImageWriteBlueprintLibrary.export_to_disk(image, output_path)
            if not ok:
                return "export_to_disk failed for " + output_path
            return None
        finally:
            try:
                unreal.EditorAssetLibrary.delete_asset(util.get_path_name())
            except Exception:  # noqa: BLE001
                pass
    except Exception as exc:  # noqa: BLE001
        return "{}: {}".format(type(exc).__name__, str(exc)[:200])


def main():
    request = read_request()
    result_path = request.get("resultPath", "")
    asset_path = request.get("assetPath", "")
    properties = request.get("properties") or []
    width = int(request.get("width") or 1920)
    height = int(request.get("height") or 1080)
    with_image = bool(request.get("withImage", False))
    image_path = request.get("imagePath", "")

    result = {
        "assetPath": asset_path,
        "widgets": [],
        "widgetCount": 0,
        "warnings": [],
        "errors": [],
        "image": None,
    }

    try:
        blueprint = unreal.load_asset(asset_path)
    except Exception as exc:  # noqa: BLE001
        blueprint = None
        result["errors"].append("load_asset failed: {}".format(exc))
    if blueprint is None:
        result["errors"].append("{} not found".format(asset_path))
    elif not isinstance(blueprint, unreal.WidgetBlueprint):
        result["errors"].append("{} is a {}, not a WidgetBlueprint".format(
            asset_path, blueprint.get_class().get_name()))
    else:
        # UE Python does not expose WidgetBlueprint.WidgetTree: the property is protected and
        # `WidgetBlueprintLibrary` does not exist in the Python bindings. UE-UMG-MCP solves this with a
        # C++ editor plugin; this bundle cannot assume one is installed. Report the boundary plainly
        # rather than pretending a geometry/image export succeeded.
        tree = None
        try:
            tree = blueprint.get_editor_property("widget_tree")
        except Exception:  # noqa: BLE001
            result["errors"].append(
                "WidgetBlueprint.WidgetTree is protected in UE Python and cannot be read here. "
                "Install a C++ helper plugin (for example UE-UMG-MCP) to expose hierarchy, geometry and rendering."
            )
        if tree is not None:
            walk_tree(tree.get_editor_property("root_widget"), result["widgets"], properties)
            result["widgetCount"] = len(result["widgets"])
            with_geometry = sum(1 for w in result["widgets"] if w.get("geometry"))
            if with_geometry == 0:
                result["warnings"].append(
                    "no widget has Slate geometry: the asset has not been opened in a designer yet, "
                    "so bounds are unavailable"
                )

            if with_image:
                if not image_path:
                    result["warnings"].append("withImage was set but no imagePath was given")
                else:
                    error = render_to_png(blueprint, image_path, width, height)
                    if error is not None:
                        result["warnings"].append("PNG render failed: " + error)
                    elif os.path.isfile(image_path):
                        result["image"] = {"path": image_path, "bytes": os.path.getsize(image_path),
                                           "width": width, "height": height}
                    else:
                        result["warnings"].append("render reported success but no file was written")

    with open(result_path, "w", encoding="utf-8") as handle:
        json.dump(result, handle, ensure_ascii=False)


try:
    main()
except Exception as exc:  # noqa: BLE001 - the result file is the only channel back
    try:
        request = read_request()
        with open(request.get("resultPath", "result.json"), "w", encoding="utf-8") as handle:
            json.dump({"widgets": [], "widgetCount": 0, "errors": ["fatal: {}".format(exc)]}, handle)
    except Exception:  # noqa: BLE001
        pass
